import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

/**
 * The Profit & Loss report is served from a cached RTK Query endpoint, so any
 * mutation that changes what it would return must invalidate `ProfitAndLoss`
 * or the page keeps showing pre-mutation figures until a manual reload.
 *
 * Two distinct reasons a mutation qualifies:
 *  - it posts or reverses journal entries (changes the figures);
 *  - it changes the Chart of Accounts or accounting settings (changes section
 *    MEMBERSHIP, so rows move between sections with no new posting at all).
 *
 * Asserted against the source text because RTK Query does not expose an
 * endpoint's `invalidatesTags` on the built slice at runtime.
 */
const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8')

const accountingApi = read('accountingApi.ts')
const inventoryApi = read('inventoryApi.ts')
const crossSlice = read('invalidateAccountingReports.ts')

// Formatting can wrap callbacks around nested arrays. Inspect returned arrays rather
// than source lines, and never combine tags from different return branches.
const assertPairedInvalidations = (source: string) => {
  const file = ts.createSourceFile('accountingApi.ts', source, ts.ScriptTarget.Latest, true)
  const unsupported = (node: ts.Node): never => {
    throw new Error(`Unsupported invalidatesTags syntax: ${node.getText(file)}`)
  }
  const propertyName = (name: ts.PropertyName) => {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
    if (ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression))
      return name.expression.text
    return undefined
  }
  let pairedArrays = 0
  const inspectExpression = (expression: ts.Expression, membershipOnly: boolean): void => {
    if (ts.isParenthesizedExpression(expression)) {
      inspectExpression(expression.expression, membershipOnly)
    } else if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
      if (ts.isBlock(expression.body)) {
        if (!inspectStatement(expression.body, membershipOnly)) unsupported(expression.body)
      } else inspectExpression(expression.body, membershipOnly)
    } else if (ts.isConditionalExpression(expression)) {
      inspectExpression(expression.whenTrue, membershipOnly)
      inspectExpression(expression.whenFalse, membershipOnly)
    } else if (ts.isArrayLiteralExpression(expression)) {
      const tags = expression.elements.map((element) => {
        if (ts.isStringLiteral(element)) return element.text
        if (ts.isObjectLiteralExpression(element)) {
          if (
            element.properties.some(
              (property) =>
                !ts.isPropertyAssignment(property) || propertyName(property.name) === undefined,
            )
          ) {
            return unsupported(element)
          }
          const types = element.properties.filter(
            (property) => propertyName(property.name) === 'type',
          )
          const type = types.length === 1 ? types[0] : undefined
          if (type && ts.isPropertyAssignment(type) && ts.isStringLiteral(type.initializer)) {
            return type.initializer.text
          }
        }
        return unsupported(element)
      })
      const trialBalance = tags.includes('TrialBalance')
      const profitAndLoss = tags.includes('ProfitAndLoss')
      if (trialBalance || (profitAndLoss && !membershipOnly)) {
        pairedArrays++
        expect(tags, `missing ProfitAndLoss in: ${expression.getText(file)}`).toContain(
          'ProfitAndLoss',
        )
        expect(tags, `missing TrialBalance in: ${expression.getText(file)}`).toContain(
          'TrialBalance',
        )
      }
    } else unsupported(expression)
  }
  const inspectStatement = (statement: ts.Statement, membershipOnly: boolean): boolean => {
    if (ts.isBlock(statement)) {
      // Map before some: every return must be inspected, including later ones.
      return statement.statements
        .map((child) => inspectStatement(child, membershipOnly))
        .some(Boolean)
    }
    if (ts.isReturnStatement(statement) && statement.expression) {
      inspectExpression(statement.expression, membershipOnly)
      return true
    }
    if (ts.isIfStatement(statement)) {
      const thenReturns = inspectStatement(statement.thenStatement, membershipOnly)
      const elseReturns = statement.elseStatement
        ? inspectStatement(statement.elseStatement, membershipOnly)
        : false
      return thenReturns || elseReturns
    }
    return unsupported(statement)
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isMethodDeclaration(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)) &&
      propertyName(node.name) === 'invalidatesTags'
    )
      unsupported(node)
    if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'invalidatesTags') {
      // These two existing endpoints also invalidate report membership without
      // changing ledger figures, as covered by the dedicated tests below.
      let parent: ts.Node = node.parent
      let membershipOnly = false
      while (parent) {
        if (ts.isPropertyAssignment(parent)) {
          membershipOnly = ['updateAccount', 'updateAccountingSettings'].includes(
            propertyName(parent.name),
          )
          break
        }
        parent = parent.parent
      }
      inspectExpression(node.initializer, membershipOnly)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  expect(pairedArrays).toBeGreaterThan(0)
}

describe('Profit & Loss cache invalidation', () => {
  it('pairs ProfitAndLoss with every TrialBalance invalidation', () => {
    assertPairedInvalidations(accountingApi)
  })

  it.each([
    [
      'conditional callback',
      "(result, error) => (error ? [] : ['JournalEntry', 'TrialBalance', 'BalanceSheet', 'FormB'])",
    ],
    [
      'indexed object callback',
      "(r, e, ids) => [{ type: 'Expense', id: ids[0] }, 'TrialBalance', 'BalanceSheet', 'FormB']",
    ],
    ['wrapped callback', "(r, e) =>\n e ? [] : ['TrialBalance']"],
    ['reverse pairing', "() => ['ProfitAndLoss']"],
    ['separate branches', "(r, e) => e ? ['ProfitAndLoss'] : ['TrialBalance']"],
    ['unrelated condition', "() => 'ProfitAndLoss' ? ['TrialBalance'] : []"],
    ['unrelated object id', "() => [{ type: 'Expense', id: 'ProfitAndLoss' }, 'TrialBalance']"],
    [
      'later block return',
      "(r, e) => { if (e) return ['TrialBalance', 'ProfitAndLoss']; return ['TrialBalance'] }",
    ],
  ])('rejects an unpaired %s', (_name, expression) => {
    expect(() =>
      assertPairedInvalidations(`const endpoint = { invalidatesTags: ${expression} }`),
    ).toThrow(/missing (ProfitAndLoss|TrialBalance)/)
  })

  it.each([
    "['TrialBalance', 'ProfitAndLoss']",
    "(result, error) => (error ? [] : ['JournalEntry', 'TrialBalance', 'ProfitAndLoss', 'BalanceSheet', 'FormB'])",
    "(r, e, ids) => [{ type: 'Expense', id: ids[0] }, 'TrialBalance', 'ProfitAndLoss', 'BalanceSheet', 'FormB']",
    "(r, e) =>\n e ? [] : ['TrialBalance', 'ProfitAndLoss']",
    "(r, e) => { if (e) return []; return ['TrialBalance', 'ProfitAndLoss'] }",
    "function (r, e) { if (e) { return [] } else { return ['TrialBalance', 'ProfitAndLoss'] } }",
    "[{ type: 'TrialBalance', id: ids[0] }, { type: 'ProfitAndLoss', id: ids[1] }]",
  ])('accepts paired return expressions: %s', (expression) => {
    expect(() =>
      assertPairedInvalidations(`const endpoint = { invalidatesTags: ${expression} }`),
    ).not.toThrow()
  })

  it.each([
    'tags',
    '() => getTags()',
    "['TrialBalance', ...tags]",
    '[{ type: tagType }]',
    '() => {}',
    "[{ type: 'TrialBalance', [key]: value }, 'ProfitAndLoss']",
  ])('fails explicitly for unsupported return syntax: %s', (expression) => {
    expect(() =>
      assertPairedInvalidations(`const endpoint = { invalidatesTags: ${expression} }`),
    ).toThrow('Unsupported invalidatesTags syntax')
  })

  it('requires at least one paired invalidation array', () => {
    expect(() => assertPairedInvalidations('const endpoint = { invalidatesTags: [] }')).toThrow(
      /greater than 0/,
    )
  })

  it('declares the ProfitAndLoss tag type', () => {
    expect(accountingApi).toMatch(/tagTypes:[^\]]*'ProfitAndLoss'/)
  })

  it('invalidates ProfitAndLoss when the Chart of Accounts changes', () => {
    // A new or edited account can change which section a row belongs to.
    const createAccount = accountingApi.slice(accountingApi.indexOf('createAccount:'))
    expect(createAccount.slice(0, 400)).toContain('ProfitAndLoss')
  })

  it('invalidates ProfitAndLoss when accounting settings change', () => {
    // Re-pointing salesRevenueAccountId or cogsAccountId moves whole subtrees
    // between sections without any new posting.
    const settings = accountingApi.slice(accountingApi.indexOf('updateAccountingSettings:'))
    expect(settings.slice(0, 400)).toContain('ProfitAndLoss')
  })

  it('includes ProfitAndLoss in the cross-slice invalidation helper', () => {
    expect(crossSlice).toContain('ProfitAndLoss')
  })

  it.each(['completeStockAdjustment', 'revertStockAdjustment'])(
    'wires %s to the cross-slice accounting invalidation',
    (endpointName) => {
      // Stock adjustments post STOCK_ADJUSTMENT journal entries, which feed
      // the Inventory Adjustments row. inventoryApi cannot invalidate
      // accountingApi tags directly, so it must go through onQueryStarted.
      const block = inventoryApi.slice(inventoryApi.indexOf(`${endpointName}:`))
      expect(block.indexOf(`${endpointName}:`)).toBe(0)
      expect(block.slice(0, 700)).toContain('invalidateAccountingReportsOnSuccess')
    },
  )
})
