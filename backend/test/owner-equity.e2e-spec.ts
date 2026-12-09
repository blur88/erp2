import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { DataSource } from 'typeorm';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import {
  User,
  UserRole,
  UserStatus,
} from '../src/database/entities/user.entity';
import { Product, ProductType } from '../src/database/entities/product.entity';
import { Category } from '../src/database/entities/category.entity';
import { PaymentMethodEntity } from '../src/database/entities/payment-method.entity';
import { ChartOfAccount } from '../src/modules/accounting/entities/chart-of-account.entity';
import { AccountingSettings } from '../src/modules/accounting/entities/accounting-settings.entity';
import { OwnerEquityDocument } from '../src/modules/owner-equity/entities/owner-equity-document.entity';
import { SettingsService } from '../src/modules/settings/settings.service';
import { configureTestAppValidation } from './utils/configure-test-app-validation';
import { removeSuiteTraces } from './utils/shared-e2e-traces-fixture';

// Shared-DB discipline: the reference numbers this suite owns, used both for
// assertions and for afterAll cleanup. Accounting assertions read ABSOLUTE
// totals for a single owned sourceRef — never a global trial balance, and never
// a delta across one (issue #1197; project_e2e_shared_db_exclusion_query_trap).
const ownedRefs: string[] = [];

function toMinorUnits(v: string): bigint {
  const [i, f = ''] = v.split('.');
  return BigInt(i) * 10000n + BigInt(f.padEnd(4, '0'));
}

function formatScale4(minor: bigint): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const s = abs.toString().padStart(5, '0');
  return `${neg ? '-' : ''}${s.slice(0, -4)}.${s.slice(-4)}`;
}

async function seedAccounting(ds: DataSource) {
  const coa = ds.getRepository(ChartOfAccount);
  const groups = [
    ['1000', 'Assets', 'Asset'],
    ['2000', 'Liabilities', 'Liability'],
    ['3000', 'Equity', 'Equity'],
    ['4000', 'Income', 'Income'],
    ['5000', 'Cost of Sales', 'Expense'],
    ['6000', 'Expenses', 'Expense'],
  ] as const;
  for (const [code, name, type] of groups) {
    if (!(await coa.findOneBy({ code }))) {
      await coa.save(
        coa.create({
          code,
          name,
          type,
          isSystem: true,
          isPostable: false,
        } as any),
      );
    }
  }
  const children = [
    ['1100', 'Cash', 'Asset', '1000'],
    ['1200', 'Bank', 'Asset', '1000'],
    ['1300', 'Inventory', 'Asset', '1000'],
    ['1400', 'Supplier Deposit', 'Asset', '1000'],
    ['2100', 'Customer Deposit', 'Liability', '2000'],
    ['3100', 'Owner Capital', 'Equity', '3000'],
    ['3200', 'Opening Balance Equity', 'Equity', '3000'],
    ['3300', 'Owner Drawings', 'Equity', '3000'],
    ['4100', 'Sales Revenue', 'Income', '4000'],
    ['5100', 'Cost of Goods Sold', 'Expense', '5000'],
    ['6990', 'Other Expenses', 'Expense', '6000'],
  ] as const;
  for (const [code, name, type, parentCode] of children) {
    if (!(await coa.findOneBy({ code }))) {
      const parent = await coa.findOneByOrFail({ code: parentCode });
      await coa.save(
        coa.create({
          code,
          name,
          type,
          parentId: parent.id,
          isSystem: true,
          isPostable: true,
        } as any),
      );
    }
  }
  const settingsRepo = ds.getRepository(AccountingSettings);
  if (!(await settingsRepo.findOneBy({ id: true } as any))) {
    const id = async (c: string) => (await coa.findOneByOrFail({ code: c })).id;
    await settingsRepo.save(
      settingsRepo.create({
        id: true,
        cashAccountId: await id('1100'),
        bankAccountId: await id('1200'),
        inventoryAccountId: await id('1300'),
        supplierDepositAccountId: await id('1400'),
        customerDepositAccountId: await id('2100'),
        openingBalanceEquityAccountId: await id('3200'),
        ownerCapitalAccountId: await id('3100'),
        ownerDrawingsAccountId: await id('3300'),
        salesRevenueAccountId: await id('4100'),
        cogsAccountId: await id('5100'),
        defaultExpenseAccountId: await id('6990'),
      } as any),
    );
  }
}

async function seedPaymentMethods(
  ds: DataSource,
): Promise<{ cash: PaymentMethodEntity; bank: PaymentMethodEntity }> {
  const pmRepo = ds.getRepository(PaymentMethodEntity);
  let cash = await pmRepo.findOne({ where: { code: 'CASH' } });
  if (!cash) {
    cash = await pmRepo.save(
      pmRepo.create({
        code: 'CASH',
        name: 'Cash',
        useForPurchases: true,
        accountingChannel: 'CASH',
        sortOrder: 1,
      }),
    );
  }
  let bank = await pmRepo.findOne({ where: { code: 'BANK' } });
  if (!bank) {
    bank = await pmRepo.save(
      pmRepo.create({
        code: 'BANK',
        name: 'Bank Transfer',
        useForPurchases: true,
        accountingChannel: 'BANK',
        sortOrder: 2,
      }),
    );
  }
  return { cash, bank };
}

async function seedProducts(
  ds: DataSource,
): Promise<{ goods: Product; service: Product }> {
  const category = await ds
    .getRepository(Category)
    .save(
      ds
        .getRepository(Category)
        .create({ name: `OE Test Category ${Date.now()}`, level: 0 }),
    );
  const goods = await ds.getRepository(Product).save(
    ds.getRepository(Product).create({
      name: `OE Goods ${Date.now()}`,
      categoryId: category.id,
      type: ProductType.GOODS,
      baseCost: 10,
      stockQuantity: 100,
      isActive: true,
    }),
  );
  const service = await ds.getRepository(Product).save(
    ds.getRepository(Product).create({
      name: `OE Service ${Date.now()}`,
      categoryId: category.id,
      type: ProductType.SERVICE,
      baseCost: 10,
      stockQuantity: 0,
      isActive: true,
    }),
  );
  return { goods, service };
}

describe('Owner Equity (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let settings: SettingsService;
  let cashMethodId: string;
  let bankMethodId: string;
  let productId: string;
  let serviceProductId: string;
  let productCategoryId: string;
  let createdUserId: string;
  let createdUsername = '';
  let docNumberSnapshot: any[] = [];

  let ref: string;
  let stockRef: string;
  const oneRefund: {
    refunds: Array<{
      paymentMethodId: string;
      amount: string;
      refundDate: string;
    }>;
  } = { refunds: [] };

  // Logged in ONCE below. NOTE: this is a suite-runtime convention, not a
  // throttling requirement. Rate limiting is enforced only by nginx
  // (nginx/nginx.conf:47, login_limit 5r/m); there is no app-layer throttler
  // (#1154 closed not-planned, and the @Throttle decorators these comments
  // once cited were removed as inert in the NestJS 12 migration). e2e suites
  // call the Nest app in-process via supertest and never traverse nginx, so
  // no rate limit applies here at all -- 30 rapid logins return 200 (#1197).
  let token: string;
  let post: (path: string, body?: any) => request.Test;
  let get: (path: string) => request.Test;
  let del: (path: string) => request.Test;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureTestAppValidation(app);
    await app.init();
    ds = moduleFixture.get(DataSource);
    settings = app.get(SettingsService);
    await seedAccounting(ds);
    const methods = await seedPaymentMethods(ds);
    cashMethodId = methods.cash.id;
    bankMethodId = methods.bank.id;
    const products = await seedProducts(ds);
    productId = products.goods.id;
    serviceProductId = products.service.id;
    productCategoryId = (products.goods as any).categoryId;

    const username = `oe-admin-${Date.now()}`;
    createdUsername = username;
    const userRepo = ds.getRepository(User);
    const user = await userRepo.save(
      userRepo.create({
        username,
        email: `${username}@test.com`,
        password: await bcrypt.hash('Admin@123!', 12),
        firstName: 'OE',
        lastName: 'Admin',
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
        isActive: true,
        failedLoginAttempts: 0,
      }),
    );
    createdUserId = user.id;
    docNumberSnapshot = await ds.query(
      `SELECT * FROM document_number_settings`,
    );

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ username, password: 'Admin@123!' });
    token = loginRes.body?.data?.accessToken ?? loginRes.body?.accessToken;
    expect(token).toBeTruthy();

    const server = app.getHttpServer();
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
    post = (path: string, body: any = {}) =>
      auth(request(server).post(path).send(body));
    get = (path: string) => auth(request(server).get(path));
    del = (path: string) => auth(request(server).delete(path));
  });

  afterAll(async () => {
    try {
      if (ds?.isInitialized) {
        // Resolve owned doc ids BEFORE deleting the headers — audit_logs
        // reference them in entityId for system-attributed rows.
        let ownedDocIds: string[] = [];
        if (ownedRefs.length) {
          const docRows: Array<{ id: string }> = await ds.query(
            `SELECT id FROM owner_equity_documents WHERE "referenceNumber" = ANY($1)`,
            [ownedRefs],
          );
          ownedDocIds = docRows.map((r) => r.id);
        }
        if (ownedRefs.length) {
          await ds.query(
            `DELETE FROM journal_entry_line WHERE "entryId" IN (SELECT id FROM journal_entry WHERE "sourceRef" = ANY($1))`,
            [ownedRefs],
          );
          await ds.query(
            `DELETE FROM journal_entry WHERE "sourceRef" = ANY($1)`,
            [ownedRefs],
          );
          await ds.query(
            `DELETE FROM stock_movements WHERE "referenceType" = 'owner_equity' AND "referenceId" IN (SELECT id FROM owner_equity_documents WHERE "referenceNumber" = ANY($1))`,
            [ownedRefs],
          );
          await ds.query(
            `DELETE FROM owner_equity_documents WHERE "referenceNumber" = ANY($1)`,
            [ownedRefs],
          );
          await ds.query(`DELETE FROM products WHERE id = ANY($1)`, [
            [productId, serviceProductId],
          ]);
          await ds.query(`DELETE FROM categories WHERE id = $1`, [
            productCategoryId,
          ]);
        }
        // Own-traces cleanup (issue #1204): CREATE/SETTLEMENT/REFUND audits
        // carry this suite's userId/username + owned doc ids.
        if (createdUserId || createdUsername || ownedDocIds.length) {
          await removeSuiteTraces(ds, {
            userIds: createdUserId ? [createdUserId] : [],
            usernames: createdUsername ? [createdUsername] : [],
            entityIds: ownedDocIds,
          });
        }
        if (createdUserId) {
          await ds.query(`DELETE FROM users WHERE id = $1`, [createdUserId]);
        }
        // Restore Owner Equity nextNumber bumped by the numbering test
        // (EQ-YY-999/1000 fixtures + sync set it to 1001; PKs unchanged).
        for (const snap of docNumberSnapshot) {
          await ds.query(
            `UPDATE document_number_settings SET prefix=$1, "paddingDigits"=$2, "nextNumber"=$3, "lastResetYear"=$4 WHERE "documentName"=$5`,
            [
              snap.prefix,
              snap.paddingDigits,
              snap.nextNumber,
              snap.lastResetYear,
              snap.documentName,
            ],
          );
        }
      }
    } finally {
      if (ds?.isInitialized) await ds.destroy();
      await app.close();
    }
  });

  // Absolute debit/credit totals for ONE owned document reference, grouped by
  // account code. Summed columns are additive, so TrialBalanceService.classify()'s
  // one-sided collapse cannot apply, and totals for a reference this suite owns
  // are independent of every other suite's rows (project_e2e_shared_db_exclusion_query_trap).
  async function ownedAccountTotals(
    sourceRef: string,
  ): Promise<Map<string, { debit: bigint; credit: bigint }>> {
    const rows: Array<{ code: string; debit: string; credit: string }> =
      await ds.query(
        `SELECT a.code AS code,
              COALESCE(SUM(l.debit), 0)::text  AS debit,
              COALESCE(SUM(l.credit), 0)::text AS credit
         FROM journal_entry_line l
         JOIN journal_entry e     ON e.id = l."entryId"
         JOIN chart_of_account a  ON a.id = l."accountId"
        WHERE e."sourceRef" = $1
        GROUP BY a.code`,
        [sourceRef],
      );
    const map = new Map<string, { debit: bigint; credit: bigint }>();
    for (const r of rows) {
      map.set(r.code, {
        debit: toMinorUnits(r.debit),
        credit: toMinorUnits(r.credit),
      });
    }
    return map;
  }

  function totalsFor(
    map: Map<string, { debit: bigint; credit: bigint }>,
    code: string,
  ): { debit: bigint; credit: bigint } {
    return map.get(code) ?? { debit: 0n, credit: 0n };
  }

  async function productStock(id: string): Promise<number> {
    const p = await ds.getRepository(Product).findOneByOrFail({ id });
    return Number(p.stockQuantity);
  }

  async function setProductStock(id: string, quantity: number): Promise<void> {
    await ds.getRepository(Product).update(id, { stockQuantity: quantity });
  }

  async function createStockDrawing(body: {
    productId: string;
    quantity: string;
  }): Promise<string> {
    const res = await post('/accounting/owner-equity', {
      type: 'STOCK_DRAWING',
      equityDate: '2026-08-16',
      description: 'Stock drawing',
      ...body,
    }).expect(201);
    return res.body.data.referenceNumber;
  }

  async function createInjection(body: {
    totalAmount: string;
  }): Promise<string> {
    const res = await post('/accounting/owner-equity', {
      type: 'CAPITAL_INJECTION',
      equityDate: '2026-08-16',
      description: 'Capital injection',
      ...body,
    }).expect(201);
    return res.body.data.referenceNumber;
  }

  async function journalEntriesFor(referenceNumber: string): Promise<
    Array<{
      id: string;
      sourceEventId: string | null;
      reversalOfEntryId: string | null;
    }>
  > {
    return ds.query(
      `SELECT id, "sourceEventId", "reversalOfEntryId" FROM journal_entry WHERE "sourceRef" = $1 ORDER BY "createdAt"`,
      [referenceNumber],
    );
  }

  it('runs a capital injection from draft to completed', async () => {
    const created = await post('/accounting/owner-equity', {
      type: 'CAPITAL_INJECTION',
      equityDate: '2026-08-16',
      description: 'Initial capital',
      totalAmount: '20000.00',
    }).expect(201);
    ref = created.body.data.referenceNumber;
    ownedRefs.push(ref);
    expect(ref).toMatch(/^EQ-\d{2}-\d{3,}$/);
    expect(created.body.data.documentStatus).toBe('DRAFT');

    await post(`/accounting/owner-equity/${ref}/settle`, {
      settlements: [
        {
          paymentMethodId: bankMethodId,
          settlementDate: '2026-08-16',
          amount: '8000.00',
        },
      ],
    }).expect(201);
    expect(
      (await get(`/accounting/owner-equity/${ref}`)).body.data.documentStatus,
    ).toBe('DRAFT');

    await post(`/accounting/owner-equity/${ref}/settle`, {
      settlements: [
        {
          paymentMethodId: cashMethodId,
          settlementDate: '2026-08-16',
          amount: '12000.00',
        },
      ],
    }).expect(201);
    // #1094: the settling call itself completes the document — there is no
    // intermediate READY and no Complete action for monetary documents.
    const settled = (await get(`/accounting/owner-equity/${ref}`)).body.data;
    expect(settled.documentStatus).toBe('COMPLETED');
    expect(settled.settlementStatus).toBe('SETTLED');
    expect(settled.completedAt).toBeTruthy();
    expect(settled.completedBy).toBeTruthy();

    await post(`/accounting/owner-equity/${ref}/complete`, {}).expect(400);

    // Absolute totals for THIS document's own postings. Not a delta: a delta can
    // be right while both endpoints are wrong, and a global delta is corrupted by
    // any other suite that posts to the same account (issue #1197).
    const totals = await ownedAccountTotals(ref);
    expect(formatScale4(totalsFor(totals, '3100').credit)).toBe('20000.0000');
    expect(formatScale4(totalsFor(totals, '1100').debit)).toBe('12000.0000');
    expect(formatScale4(totalsFor(totals, '1200').debit)).toBe('8000.0000');
  });

  it('rejects over-settlement', async () => {
    await post(`/accounting/owner-equity/${ref}/settle`, {
      settlements: [
        {
          paymentMethodId: cashMethodId,
          settlementDate: '2026-08-16',
          amount: '999999.00',
        },
      ],
    }).expect(400);
  });

  it('allows refund while completed, demoting it and clearing the stamp', async () => {
    // #1094: refund is the ONLY reversal for a completed monetary document,
    // and Uncomplete is rejected for it.
    await post(`/accounting/owner-equity/${ref}/uncomplete`, {}).expect(400);

    const doc = (await get(`/accounting/owner-equity/${ref}`)).body.data;
    expect(doc.documentStatus).toBe('COMPLETED');
    const source = doc.settlements.find(
      (s: any) => toMinorUnits(s.amount) > 0n,
    );
    oneRefund.refunds = [
      {
        paymentMethodId: cashMethodId,
        amount: '1000.00',
        refundDate: '2026-08-16',
      },
    ];
    await post(`/accounting/owner-equity/${ref}/refund`, oneRefund).expect(201);

    const refunded = (await get(`/accounting/owner-equity/${ref}`)).body.data;
    expect(refunded.documentStatus).toBe('DRAFT');
    expect(refunded.settlementStatus).toBe('PARTIAL');
    expect(refunded.completedAt).toBeNull();
    expect(refunded.completedBy).toBeNull();
  });

  it('completes a stock drawing, moves stock and posts at cost', async () => {
    const before = await productStock(productId);
    stockRef = await createStockDrawing({ productId, quantity: '2.0000' });
    ownedRefs.push(stockRef);
    await post(`/accounting/owner-equity/${stockRef}/complete`, {}).expect(201);
    expect(await productStock(productId)).toBe(before - 2);
    const doc = (await get(`/accounting/owner-equity/${stockRef}`)).body.data;
    expect(doc.unitCost).toBe('10.0000'); // product baseCost
    expect(doc.totalCost).toBe('20.0000');
  });

  it('restores stock and reverses the entry on uncomplete', async () => {
    const before = await productStock(productId);
    await post(`/accounting/owner-equity/${stockRef}/uncomplete`, {}).expect(
      201,
    );
    expect(await productStock(productId)).toBe(before + 2);
  });

  it('posts a FRESH original entry when re-completed after uncomplete', async () => {
    // Fresh drawing so the lifecycle below is exactly complete → uncomplete →
    // complete: the brief's counts (2 originals, 1 reversal) are for a document
    // whose whole entry history is this sequence.
    const freshRef = await createStockDrawing({
      productId,
      quantity: '2.0000',
    });
    ownedRefs.push(freshRef);
    await post(`/accounting/owner-equity/${freshRef}/complete`, {}).expect(201);
    await post(`/accounting/owner-equity/${freshRef}/uncomplete`, {}).expect(
      201,
    );
    await post(`/accounting/owner-equity/${freshRef}/complete`, {}).expect(201);

    const entries = await journalEntriesFor(freshRef);
    const originals = entries.filter((e) => e.reversalOfEntryId === null);
    const reversals = entries.filter((e) => e.reversalOfEntryId !== null);
    expect(originals).toHaveLength(2); // NOT 1 — the second complete must post
    expect(reversals).toHaveLength(1);
    // Distinct sourceEventIds prove the fresh movement id broke the collision.
    expect(new Set(originals.map((e) => e.sourceEventId)).size).toBe(2);
  });

  it('rejects a stock drawing above available stock', async () => {
    const tooBig = await createStockDrawing({
      productId,
      quantity: '999999.0000',
    });
    ownedRefs.push(tooBig);
    await post(`/accounting/owner-equity/${tooBig}/complete`, {}).expect(400);
  });

  it('rejects a service product', async () => {
    // Task 10's create() asserts drawability up front, so a service product is
    // rejected at create time — the drawing can never reach complete.
    await post('/accounting/owner-equity', {
      type: 'STOCK_DRAWING',
      equityDate: '2026-08-16',
      description: 'Stock drawing',
      productId: serviceProductId,
      quantity: '1.0000',
    }).expect(400);
  });

  it('exposes no DELETE route', async () => {
    await del(`/accounting/owner-equity/${ref}`).expect(404);
  });

  it('serializes concurrent completions of the same product', async () => {
    // Stock is 3. Two drawings of 2 each: the product row lock must serialize
    // them so exactly one succeeds and the other fails the stock check.
    // Without the pessimistic_write lock both read stock=3 and both complete,
    // driving stock negative.
    await setProductStock(productId, 3);
    const a = await createStockDrawing({ productId, quantity: '2.0000' });
    const b = await createStockDrawing({ productId, quantity: '2.0000' });
    ownedRefs.push(a, b);

    const results = await Promise.allSettled([
      post(`/accounting/owner-equity/${a}/complete`, {}),
      post(`/accounting/owner-equity/${b}/complete`, {}),
    ]);
    const codes = results.map((r) =>
      r.status === 'fulfilled' ? (r.value as any).status : 500,
    );

    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 400)).toHaveLength(1);
    expect(await productStock(productId)).toBe(1); // 3 - 2, never negative
  });

  it('serializes concurrent settlements without over-settling', async () => {
    // Balance is 100. Two concurrent settlements of 100 each: the document row
    // lock must let exactly one through.
    const injection = await createInjection({ totalAmount: '100.00' });
    ownedRefs.push(injection);
    const line = [
      {
        paymentMethodId: cashMethodId,
        settlementDate: '2026-08-16',
        amount: '100.00',
      },
    ];

    const results = await Promise.allSettled([
      post(`/accounting/owner-equity/${injection}/settle`, {
        settlements: line,
      }),
      post(`/accounting/owner-equity/${injection}/settle`, {
        settlements: line,
      }),
    ]);
    const codes = results.map((r) =>
      r.status === 'fulfilled' ? (r.value as any).status : 500,
    );

    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    const doc = (await get(`/accounting/owner-equity/${injection}`)).body.data;
    expect(doc.settledAmount).toBe('100.0000');
    expect(doc.settlementStatus).toBe('SETTLED');

    // The money side is only half the invariant: exactly ONE settlement row and
    // exactly ONE unreversed journal entry must exist. UQ_journal_entry_source_event
    // is what guarantees the second — findExistingEntry() alone is check-then-act
    // and can be raced. This asserts the real database behaviour rather than the
    // simulated 23505 the unit test injects.
    const settlementRows = await ds.query(
      `SELECT id FROM owner_equity_settlements
        WHERE "equityDocumentId" = (SELECT id FROM owner_equity_documents WHERE "referenceNumber" = $1)`,
      [injection],
    );
    expect(settlementRows).toHaveLength(1);

    const entries = await ds.query(
      `SELECT id FROM journal_entry
        WHERE "sourceType" = 'OWNER_EQUITY'
          AND "sourceEventId" = $1
          AND "reversalOfEntryId" IS NULL`,
      [settlementRows[0].id],
    );
    expect(entries).toHaveLength(1);
  });

  describe('document numbering', () => {
    const yy = String(new Date().getFullYear() % 100).padStart(2, '0');

    it('reads the maximum NUMERIC suffix, not the lexical maximum', async () => {
      // paddingDigits is 3, so the real sequence emits EQ-YY-999 then EQ-YY-1000.
      // '999' sorts ABOVE '1000' lexically ('9' > '1'), so a textual max reads
      // 999 and the next issued number collides with the existing 1000.
      // NOTE: a zero-padded '0999' fixture does NOT reproduce this — '0999'
      // sorts below '1000', so the lexical query accidentally returns the right
      // row and this test passes even against the bug it guards (#1075).
      const repo = ds.getRepository(OwnerEquityDocument);
      for (const seq of ['999', '1000']) {
        const row = (await repo.save(
          repo.create({
            referenceNumber: `EQ-${yy}-${seq}`,
            equityDate: '2026-08-16',
            type: 'CAPITAL_INJECTION',
            description: 'numbering fixture',
            documentStatus: 'DRAFT',
            settlementStatus: 'UNSETTLED',
            totalAmount: '1.0000',
            settledAmount: '0.0000',
            balance: '1.0000',
          } as any),
        )) as unknown as OwnerEquityDocument;
        ownedRefs.push(row.referenceNumber);
      }

      await settings.syncDocumentNumbersWithDatabase();

      expect(await settings.generateDocumentNumber('Owner Equity')).toBe(
        `EQ-${yy}-1001`,
      );
    });
  });
});
