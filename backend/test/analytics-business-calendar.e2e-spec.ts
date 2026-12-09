import { jest } from '@jest/globals';
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { DataSource, QueryRunner } from 'typeorm';
import { createDatabaseConfig } from '../src/config/database-config.factory';
import { PurchasingAnalyticsService } from '../src/modules/purchasing/services/purchasing-analytics.service';
import { InventoryAnalyticsService } from '../src/modules/inventory/services/inventory-analytics.service';
import { SalesAnalyticsService } from '../src/modules/sales/services/sales-analytics.service';
import { SalesAnalyticsController } from '../src/modules/sales/controllers/sales-analytics.controller';
import { PurchaseOrder } from '../src/database/entities/purchase-order.entity';
import { PurchaseOrderItem } from '../src/database/entities/purchase-order-item.entity';
import { Product } from '../src/database/entities/product.entity';
import { Category } from '../src/database/entities/category.entity';
import { StockMovement } from '../src/database/entities/stock-movement.entity';
import { SalesOrder } from '../src/database/entities/sales-order.entity';
import { SalesOrderItem } from '../src/database/entities/sales-order-item.entity';
import { Customer } from '../src/database/entities/customer.entity';
import { Payment } from '../src/database/entities/payment.entity';
import { SettingsService } from '../src/modules/settings/settings.service';
import { DateRange, GroupByPeriod } from '../src/common/dto/analytics.dto';

const zones = ['Asia/Kuala_Lumpur', 'America/New_York'];
function pin(now: string) {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      'nextTick',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'queueMicrotask',
      'hrtime',
      'performance',
    ],
  });
}
function record(label: string, result: unknown) {
  const hash = createHash('sha256')
    .update(
      JSON.stringify(result, (key, value) =>
        key === 'id' || key.endsWith('Id') ? undefined : value,
      ),
    )
    .digest('hex');
  process.stdout.write(`Calendar response ${label}: ${hash}\n`);
}

// #2158: real query execution, transaction-local fixtures, no app/audit exhaust.
describe('Analytics business calendar (PostgreSQL)', () => {
  let source: DataSource;
  let runner: QueryRunner;
  beforeAll(async () => {
    source = new DataSource(createDatabaseConfig(new ConfigService()));
    await source.initialize();
  });
  afterAll(async () => {
    await source?.destroy();
  });
  beforeEach(async () => {
    runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query(`SET LOCAL TIME ZONE 'UTC'`);
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await runner.rollbackTransaction();
    await runner.release();
  });
  const settings = (timezone: string) =>
    ({
      getRegionalSettings: async () => ({ timezone, lowStockThreshold: 10 }),
    }) as SettingsService;
  const purchasing = (timezone: string) =>
    new PurchasingAnalyticsService(
      runner.manager.getRepository(PurchaseOrder),
      settings(timezone),
    );
  const inventory = (timezone: string) =>
    new InventoryAnalyticsService(
      runner.manager.getRepository(Product),
      runner.manager.getRepository(Category),
      runner.manager.getRepository(StockMovement),
      runner.manager.getRepository(PurchaseOrderItem),
      settings(timezone),
    );
  const sales = (timezone: string) =>
    new SalesAnalyticsService(
      runner.manager.getRepository(SalesOrder),
      runner.manager.getRepository(Payment),
      runner.manager.getRepository(Customer),
      runner.manager.getRepository(SalesOrderItem),
      settings(timezone),
    );
  async function seedPurchases(rows: (readonly [string, number])[]) {
    const [supplier] = await runner.query(
      `INSERT INTO suppliers ("companyName") VALUES ('Calendar supplier') RETURNING id`,
    );
    for (const [date, amount] of rows) {
      await runner.query(
        `INSERT INTO purchase_orders ("orderNumber", "orderDate", "supplierId", "totalAmount") VALUES ($1,$2,$3,$4)`,
        [`calendar-${date}`, date, supplier.id, amount],
      );
    }
    return supplier.id as string;
  }
  async function seedMovements(rows: (readonly [string, number])[]) {
    const [category] = await runner.query(
      `INSERT INTO categories (name, slug) VALUES ('Calendar', 'calendar-2158') RETURNING id`,
    );
    const [product] = await runner.query(
      `INSERT INTO products (name, barcode, "baseCost", "categoryId") VALUES ('Calendar', 'calendar2158', 0, $1) RETURNING id`,
      [category.id],
    );
    for (const [instant, quantity] of rows) {
      await runner.query(
        `INSERT INTO stock_movements ("productId", "movementType", quantity, "previousBalance", "newBalance", "movementDate") VALUES ($1,'adjustment_increase',$2,0,$2,$3)`,
        [product.id, quantity, instant],
      );
    }
    return category.id as string;
  }
  async function seedSales(rows: (readonly [string, number])[]) {
    const [customer] = await runner.query(
      `INSERT INTO customers (name) VALUES ('Calendar customer') RETURNING id`,
    );
    for (const [date, amount] of rows) {
      await runner.query(
        `INSERT INTO sales_orders ("orderNumber", "orderDate", "customerId", "totalAmount") VALUES ($1,$2,$3,$4)`,
        [`calendar-${date}`, date, customer.id, amount],
      );
      await runner.query(
        `INSERT INTO payments ("customerId", "paymentDate", amount) VALUES ($1,$2,$3)`,
        [customer.id, date, amount],
      );
    }
  }

  it.each(zones)(
    'Purchasing selects business dates on SQL and payment paths in %s',
    async (timezone) => {
      const supplierId = await seedPurchases([
        ['2026-02-28', 1],
        ['2026-03-01', 10],
        ['2026-03-07', 5],
        ['2026-03-15', 100],
        ['2026-03-16', 1000],
      ]);
      pin('2026-03-15T04:00:00Z');
      const service = purchasing(timezone);
      for (const paymentStatus of [undefined, 'unpaid'] as const) {
        const query = { supplierId, paymentStatus, groupBy: GroupByPeriod.DAY };
        const custom = await service.getPurchasingAnalytics({
          ...query,
          startDate: new Date('2026-03-01'),
          endDate: new Date('2026-03-15'),
        });
        const preset = await service.getPurchasingAnalytics({
          ...query,
          dateRange: DateRange.THIS_MONTH,
        });
        expect(preset).toEqual(custom);
        expect(custom.current).toEqual({
          periodStart: '2026-03-01',
          periodEnd: '2026-03-15',
          metrics: {
            totalSpent: 115,
            totalOrders: 3,
            averageOrderValue: 115 / 3,
            activeSuppliers: 1,
          },
          periodData: [
            { period: '2026-03-01', spent: 10, orders: 1 },
            { period: '2026-03-07', spent: 5, orders: 1 },
            { period: '2026-03-15', spent: 100, orders: 1 },
          ],
        });
        expect(custom.topSuppliers).toEqual([
          {
            supplierId,
            supplierName: 'Calendar supplier',
            totalSpent: 115,
            orderCount: 3,
          },
        ]);
        record(`purchasing ${timezone} ${paymentStatus}`, {
          current: custom.current,
          topSuppliers: custom.topSuppliers.map(
            ({ supplierId: _, ...rest }) => rest,
          ),
        });
      }
    },
  );
  it.each(zones)(
    'Inventory selects and labels business instants in %s',
    async (timezone) => {
      const categoryId = await seedMovements([
        ['2026-02-28T15:30:00Z', 1],
        ['2026-02-28T20:00:00Z', 10],
        ['2026-03-07T10:00:00Z', 5],
        ['2026-03-15T15:30:00Z', 100],
        ['2026-03-16T02:00:00Z', 1000],
      ]);
      pin('2026-03-15T04:00:00Z');
      const service = inventory(timezone);
      const query = { categoryId, groupBy: GroupByPeriod.DAY };
      const custom = await service.getInventoryDashboardAnalytics({
        ...query,
        startDate: new Date('2026-03-01'),
        endDate: new Date('2026-03-15'),
      });
      expect(
        await service.getInventoryDashboardAnalytics({
          ...query,
          dateRange: DateRange.THIS_MONTH,
        }),
      ).toEqual(custom);
      expect(custom.current.periodStart).toBe('2026-03-01');
      expect(custom.current.periodEnd).toBe('2026-03-15');
      expect(custom.current.metrics.stockMovementsIn).toBe(
        timezone === zones[0] ? 115 : 1105,
      );
      expect(custom.current.periodData).toEqual(
        timezone === zones[0]
          ? [
              { period: '2026-03-01', movementsIn: 10, movementsOut: 0 },
              { period: '2026-03-07', movementsIn: 5, movementsOut: 0 },
              { period: '2026-03-15', movementsIn: 100, movementsOut: 0 },
            ]
          : [
              { period: '2026-03-07', movementsIn: 5, movementsOut: 0 },
              { period: '2026-03-15', movementsIn: 1100, movementsOut: 0 },
            ],
      );
      expect(
        custom.recentMovements.map((m) => [m.movementDate, m.quantity]),
      ).toEqual(
        timezone === zones[0]
          ? [
              ['2026-03-15', 100],
              ['2026-03-07', 5],
              ['2026-03-01', 10],
            ]
          : [
              ['2026-03-15', 1000],
              ['2026-03-15', 100],
              ['2026-03-07', 5],
            ],
      );
      record(`inventory ${timezone}`, custom);
    },
  );

  it.each([
    [
      '2026-03-08',
      '2026-03-08T04:59:59.999Z',
      '2026-03-08T05:00:00Z',
      '2026-03-09T03:30:00Z',
      '2026-03-09T04:00:00Z',
    ],
    [
      '2026-11-01',
      '2026-11-01T03:59:59.999Z',
      '2026-11-01T04:00:00Z',
      '2026-11-02T04:30:00Z',
      '2026-11-02T05:00:00Z',
    ],
  ])(
    'Inventory includes the entire NY DST day %s',
    async (day, before, first, late, after) => {
      const categoryId = await seedMovements([
        [before, 100],
        [first, 1],
        [late, 10],
        [after, 1000],
      ]);
      const result = await inventory(
        'America/New_York',
      ).getInventoryDashboardAnalytics({
        categoryId,
        startDate: new Date(day),
        endDate: new Date(day),
        groupBy: GroupByPeriod.DAY,
      });
      expect(result.current.metrics.stockMovementsIn).toBe(11);
      expect(result.current.periodData).toEqual([
        { period: day, movementsIn: 11, movementsOut: 0 },
      ]);
      expect(
        result.recentMovements.map((m) => [m.movementDate, m.quantity]),
      ).toEqual([
        [day, 10],
        [day, 1],
      ]);
      record(`dst ${day}`, result);
    },
  );

  describe.each(zones)('comparison boundaries in %s', (timezone) => {
    it.each([
      [
        'previous_period',
        '2026-03-08',
        '2026-03-15',
        '2026-02-28',
        '2026-03-07',
      ],
      [
        'previous_period',
        '2026-03-09',
        '2026-03-09',
        '2026-03-08',
        '2026-03-08',
      ],
      [
        'previous_period',
        '2026-11-02',
        '2026-11-02',
        '2026-11-01',
        '2026-11-01',
      ],
      ['last_month', '2026-03-31', '2026-03-31', '2026-02-28', '2026-02-28'],
      ['last_month', '2024-03-31', '2024-03-31', '2024-02-29', '2024-02-29'],
      ['last_month', '2026-03-01', '2026-03-15', '2026-02-01', '2026-02-15'],
      ['last_year', '2024-02-29', '2024-02-29', '2023-02-28', '2023-02-28'],
    ] as const)(
      '%s for %s..%s includes whole %s..%s',
      async (compareWith, start, end, first, last) => {
        const rows: [string, number][] =
          first === last
            ? [[first, 11]]
            : [
                [first, 1],
                [last, 10],
              ];
        const supplierId = await seedPurchases(rows);
        // Seed local wall times directly; expected dates/totals above are literal brief examples.
        const categoryId = await seedMovements([]);
        const [product] = await runner.query(
          `SELECT id FROM products WHERE "categoryId" = $1`,
          [categoryId],
        );
        for (const [date, amount] of rows) {
          await runner.query(
            `INSERT INTO stock_movements ("productId", "movementType", quantity, "previousBalance", "newBalance", "movementDate") VALUES ($1, 'adjustment_increase', $2, 0, $2, ($3::date + TIME '23:30') AT TIME ZONE $4)`,
            [product.id, amount, date, timezone],
          );
        }
        // Exactly the next local midnight is outside the comparison, even across DST.
        await runner.query(
          `INSERT INTO stock_movements ("productId", "movementType", quantity, "previousBalance", "newBalance", "movementDate") VALUES ($1, 'adjustment_increase', 1000, 0, 1000, ($2::date + 1)::timestamp AT TIME ZONE $3)`,
          [product.id, last, timezone],
        );
        const query = {
          startDate: new Date(start),
          endDate: new Date(end),
          compareWith,
          groupBy: GroupByPeriod.DAY,
        };
        const po = await purchasing(timezone).getPurchasingAnalytics({
          ...query,
          supplierId,
        });
        const stock = await inventory(timezone).getInventoryDashboardAnalytics({
          ...query,
          categoryId,
        });
        expect(po.comparison).toMatchObject({
          periodStart: first,
          periodEnd: last,
          metrics: { totalSpent: 11, totalOrders: rows.length },
        });
        expect(po.comparison!.periodData).toEqual(
          rows.map(([period, spent]) => ({ period, spent, orders: 1 })),
        );
        expect(stock.comparison).toMatchObject({
          periodStart: first,
          periodEnd: last,
          metrics: { stockMovementsIn: 11 },
        });
        expect(stock.comparison!.periodData).toEqual(
          rows.map(([period, movementsIn]) => ({
            period,
            movementsIn,
            movementsOut: 0,
          })),
        );
        record(`comparison ${timezone} ${compareWith} ${start}`, {
          po: po.comparison,
          stock: stock.comparison,
        });
      },
    );
  });

  it.each([
    ['Asia/Kuala_Lumpur', '2026-03-15T20:00Z', 1000, 1110, 1111],
    ['Asia/Kuala_Lumpur', '2026-02-28T20:00Z', 10, 1110, 1111],
    ['America/New_York', '2026-03-16T03:30Z', 100, 1110, 1111],
    ['Asia/Kuala_Lumpur', '2026-12-31T20:00Z', 7, 77, 777],
  ] as const)(
    'Sales metrics use business today/month/year in %s at %s',
    async (timezone, now, today, month, year) => {
      await seedSales([
        ['2026-02-28', 1],
        ['2026-03-01', 10],
        ['2026-03-15', 100],
        ['2026-03-16', 1000],
        ['2027-01-01', 7],
        ['2027-01-31', 70],
        ['2027-12-31', 700],
      ]);
      pin(now);
      // Payments are queried but absent from the public metrics DTO (#2159).
      // Observe real PostgreSQL counts without replacing query execution.
      const payments = runner.manager.getRepository(Payment);
      const paymentCounts: number[] = [];
      const createQuery = payments.createQueryBuilder.bind(payments);
      jest.spyOn(payments, 'createQueryBuilder').mockImplementation((alias) => {
        const qb = createQuery(alias);
        const getCount = qb.getCount.bind(qb);
        qb.getCount = async () => {
          const count = await getCount();
          paymentCounts.push(count);
          return count;
        };
        return qb;
      });
      const result = await new SalesAnalyticsController(
        sales(timezone),
      ).getDashboardMetrics();
      expect(paymentCounts.sort((a, b) => a - b)).toEqual(
        year === 777 ? [1, 2, 3] : [1, 3, 4],
      );
      expect(Object.keys(result).sort()).toEqual([
        'thisMonth',
        'thisYear',
        'today',
      ]);
      expect([
        result.today.totalRevenue,
        result.thisMonth.totalRevenue,
        result.thisYear.totalRevenue,
      ]).toEqual([today, month, year]);
      record(`sales metrics ${timezone} ${now}`, result);
    },
  );

  it.each([
    [
      'Asia/Kuala_Lumpur',
      '2026-03-15T20:00Z',
      '2026-02-14',
      '2026-03-16',
      1000,
      1111,
    ],
    [
      'America/New_York',
      '2026-03-16T03:30Z',
      '2026-02-13',
      '2026-03-15',
      100,
      111,
    ],
  ] as const)(
    'Sales trends retain 31 inclusive dates in %s',
    async (timezone, now, first, last, finalRevenue, total) => {
      await seedSales([
        ['2026-02-28', 1],
        ['2026-03-01', 10],
        ['2026-03-15', 100],
        ['2026-03-16', 1000],
      ]);
      pin(now);
      const result = await new SalesAnalyticsController(
        sales(timezone),
      ).getSalesTrends('daily', 30);
      expect(Object.keys(result).sort()).toEqual([
        'period',
        'summary',
        'trends',
      ]);
      expect(result.trends).toHaveLength(31);
      expect(result.trends[0].period).toBe(first);
      expect(result.trends.at(-1)).toMatchObject({
        period: last,
        revenue: finalRevenue,
      });
      expect(result.summary.totalRevenue).toBe(total);
      expect(Object.keys(result.trends[0]).sort()).toEqual([
        'averageOrderValue',
        'growthPercentage',
        'newCustomers',
        'orders',
        'period',
        'revenue',
      ]);
      expect(
        result.trends.find((t) => t.period === '2026-03-01')!.growthPercentage,
      ).toBe(900);
      record(`sales trends ${timezone}`, result);
    },
  );

  it.each(zones)(
    'all grouping formats and ISO week years agree in %s',
    async (timezone) => {
      const rows: [string, number][] = [
        ['2026-12-28', 1],
        ['2027-01-01', 10],
        ['2027-01-04', 100],
      ];
      const supplierId = await seedPurchases(rows);
      await seedSales(rows);
      const categoryId = await seedMovements([]);
      const [product] = await runner.query(
        `SELECT id FROM products WHERE "categoryId" = $1`,
        [categoryId],
      );
      for (const [date, quantity] of rows) {
        await runner.query(
          `INSERT INTO stock_movements ("productId", "movementType", quantity, "previousBalance", "newBalance", "movementDate") VALUES ($1, 'adjustment_increase', $2, 0, $2, ($3::date + TIME '00:30') AT TIME ZONE $4)`,
          [product.id, quantity, date, timezone],
        );
      }
      const query = {
        startDate: new Date('2026-12-28'),
        endDate: new Date('2027-01-04'),
      };
      for (const [groupBy, expected] of [
        [
          GroupByPeriod.DAY,
          [
            ['2026-12-28', 1],
            ['2027-01-01', 10],
            ['2027-01-04', 100],
          ],
        ],
        [
          GroupByPeriod.WEEK,
          [
            ['2026-53', 11],
            ['2027-01', 100],
          ],
        ],
        [
          GroupByPeriod.MONTH,
          [
            ['2026-12', 1],
            ['2027-01', 110],
          ],
        ],
        [
          GroupByPeriod.QUARTER,
          [
            ['2026-Q4', 1],
            ['2027-Q1', 110],
          ],
        ],
        [
          GroupByPeriod.YEAR,
          [
            ['2026', 1],
            ['2027', 110],
          ],
        ],
      ] as const) {
        for (const paymentStatus of [undefined, 'unpaid'] as const) {
          const po = await purchasing(timezone).getPurchasingAnalytics({
            ...query,
            supplierId,
            groupBy,
            paymentStatus,
          });
          expect(po.current.periodData.map((p) => [p.period, p.spent])).toEqual(
            expected,
          );
        }
        const stock = await inventory(timezone).getInventoryDashboardAnalytics({
          ...query,
          categoryId,
          groupBy,
        });
        expect(
          stock.current.periodData.map((p) => [p.period, p.movementsIn]),
        ).toEqual(expected);
      }
      pin('2027-01-04T12:00Z');
      const controller = new SalesAnalyticsController(sales(timezone));
      const weekly = await controller.getSalesTrends('weekly', 7);
      expect(weekly.trends.map((p) => [p.period, p.revenue])).toEqual([
        ['2026-53', 11],
        ['2027-01', 100],
      ]);
      const monthly = await controller.getSalesTrends('monthly', 7);
      expect(monthly.trends.map((p) => [p.period, p.revenue])).toEqual([
        ['2026-12', 1],
        ['2027-01', 110],
      ]);
      record(`grouping ${timezone}`, { weekly, monthly });
    },
  );
});
