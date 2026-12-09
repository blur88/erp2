import { jest } from '@jest/globals';
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { DataSource, QueryRunner } from 'typeorm';
import { createDatabaseConfig } from '../src/config/database-config.factory';
import { SalesAnalyticsService } from '../src/modules/sales/services/sales-analytics.service';
import { SalesOrder } from '../src/database/entities/sales-order.entity';
import { SalesOrderItem } from '../src/database/entities/sales-order-item.entity';
import { Customer } from '../src/database/entities/customer.entity';
import { Payment } from '../src/database/entities/payment.entity';
import { SettingsService } from '../src/modules/settings/settings.service';
import {
  DateRange,
  GroupByPeriod,
  SalesAnalyticsQueryDto,
} from '../src/modules/sales/dto/sales-analytics.dto';

// Every fixture lives in a rolled-back transaction; no application or audit exhaust.
describe('Sales Analytics business calendar (PostgreSQL)', () => {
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
    await runner.rollbackTransaction();
    await runner.release();
  });

  it('pipeline returns finite fulfillment stages and preserves its response contract', async () => {
    const [customer] = await runner.query(
      `INSERT INTO customers (name) VALUES ('Pipeline calendar') RETURNING id`,
    );
    for (const [status, amount] of [
      ['FULFILLED', 40],
      ['READY', 30],
      ['DRAFT', 20],
      ['CANCELLED', 10],
    ]) {
      await runner.query(
        `INSERT INTO sales_orders ("orderNumber", "orderDate", "customerId", status, "totalAmount") VALUES ($1, '2026-03-15', $2, $3, $4)`,
        [`pipeline-${status}`, customer.id, status, amount],
      );
    }
    await runner.query(
      `INSERT INTO sales_orders ("orderNumber", "orderDate", "customerId", status, "totalAmount") VALUES ('pipeline-outside', '2026-03-16', $1, 'FULFILLED', 1000)`,
      [customer.id],
    );
    const service = new SalesAnalyticsService(
      runner.manager.getRepository(SalesOrder),
      runner.manager.getRepository(Payment),
      runner.manager.getRepository(Customer),
      runner.manager.getRepository(SalesOrderItem),
      {
        getRegionalSettings: async () => ({ timezone: 'Asia/Kuala_Lumpur' }),
      } as SettingsService,
    );
    const result = await service.getSalesPipeline({
      startDate: new Date('2026-03-01T00:00:00Z'),
      endDate: new Date('2026-03-15T00:00:00Z'),
    });
    expect({
      ...result,
      stages: [...result.stages].sort((a, b) =>
        a.status.localeCompare(b.status),
      ),
    }).toEqual({
      stages: [
        {
          status: 'fulfilled',
          statusLabel: 'Fulfilled',
          orderCount: 1,
          totalValue: 40,
          averageValue: 40,
          percentage: 25,
        },
        {
          status: 'pending',
          statusLabel: 'Pending Fulfillment',
          orderCount: 3,
          totalValue: 60,
          averageValue: 20,
          percentage: 75,
        },
      ],
      totalOrders: 4,
      totalValue: 100,
      averageOrderValue: 25,
      conversionRate: 25,
      periodStart: new Date('2026-02-28T16:00:00Z'),
      periodEnd: new Date('2026-03-15T15:59:59.999Z'),
    });
    const empty = await service.getSalesPipeline({
      startDate: new Date('2026-04-01T00:00:00Z'),
      endDate: new Date('2026-04-01T00:00:00Z'),
    });
    expect(empty).toMatchObject({
      stages: [],
      totalOrders: 0,
      totalValue: 0,
      averageOrderValue: 0,
      conversionRate: 0,
    });
  });

  it.each(['Asia/Kuala_Lumpur', 'America/New_York'])(
    'selects exact dates in %s',
    async (timezone) => {
      const [customer] = await runner.query(
        `INSERT INTO customers (id, name, "createdAt") VALUES ('21470000-0000-4000-8000-000000000001', 'Calendar customer', '2026-02-01T00:00:00Z') RETURNING id`,
      );
      const [category] = await runner.query(
        `INSERT INTO categories (name, slug) VALUES ('Calendar category', 'calendar-2147') RETURNING id`,
      );
      const [product] = await runner.query(
        `INSERT INTO products (id, name, barcode, "baseCost", "categoryId") VALUES ('21470000-0000-4000-8000-000000000002', 'Calendar product', 'calendar2147', 0, $1) RETURNING id`,
        [category.id],
      );
      for (const [date, amount] of [
        ['2026-02-28', 1],
        ['2026-03-01', 10],
        ['2026-03-15', 100],
        ['2026-03-16', 1000],
      ]) {
        const [order] = await runner.query(
          `INSERT INTO sales_orders ("orderNumber", "orderDate", "customerId", "totalAmount") VALUES ($1, $2, $3, $4) RETURNING id`,
          [`calendar-${date}`, date, customer.id, amount],
        );
        await runner.query(
          `INSERT INTO sales_order_items ("salesOrderId", "productId", "lineNumber", quantity, "unitPrice", "totalAmount", "unitCost") VALUES ($1, $2, 1, 1, $3, $3, 0)`,
          [order.id, product.id, amount],
        );
        await runner.query(
          `INSERT INTO payments ("customerId", "paymentDate", amount) VALUES ($1, $2, $3)`,
          [customer.id, date, amount],
        );
      }
      // 03:00 on March 2 in each business zone, a period with no orders.
      const customerInstant =
        timezone === 'Asia/Kuala_Lumpur'
          ? '2026-03-01T19:00:00Z'
          : '2026-03-02T08:00:00Z';
      await runner.query(
        `INSERT INTO customers (name, "createdAt") VALUES ('Customer only day', $1)`,
        [customerInstant],
      );
      const outsideInstants =
        timezone === 'Asia/Kuala_Lumpur'
          ? ['2026-02-28T15:59:59.999Z', '2026-03-15T16:00:00Z']
          : ['2026-03-01T04:59:59.999Z', '2026-03-16T04:00:00Z'];
      for (const instant of outsideInstants) {
        await runner.query(
          `INSERT INTO customers (name, "createdAt") VALUES ('Outside calendar', $1)`,
          [instant],
        );
      }
      const settings = {
        getRegionalSettings: async () => ({ timezone }),
      } as SettingsService;
      // Payment count is currently computed but absent from the public response.
      // Observe its real database result without replacing query execution.
      const payments = runner.manager.getRepository(Payment);
      const paymentCounts: number[] = [];
      const createPaymentQuery = payments.createQueryBuilder.bind(payments);
      jest.spyOn(payments, 'createQueryBuilder').mockImplementation((alias) => {
        const qb = createPaymentQuery(alias);
        const getCount = qb.getCount.bind(qb);
        qb.getCount = async () => {
          const count = await getCount();
          paymentCounts.push(count);
          return count;
        };
        return qb;
      });
      const service = new SalesAnalyticsService(
        runner.manager.getRepository(SalesOrder),
        payments,
        runner.manager.getRepository(Customer),
        runner.manager.getRepository(SalesOrderItem),
        settings,
      );
      const query: SalesAnalyticsQueryDto = {
        startDate: new Date('2026-03-01T00:00:00Z'),
        endDate: new Date('2026-03-15T00:00:00Z'),
        groupBy: GroupByPeriod.DAY,
        compareWith: 'previous_period',
      };
      const result = await service.getSalesAnalytics(query);
      jest.useFakeTimers({
        now: new Date('2026-03-15T12:00:00Z'),
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      try {
        const preset = await service.getSalesAnalytics({
          dateRange: DateRange.THIS_MONTH,
          groupBy: GroupByPeriod.DAY,
          compareWith: 'previous_period',
        });
        expect(preset).toEqual(result);
      } finally {
        jest.useRealTimers();
      }
      expect(paymentCounts).toEqual([2, 1, 2, 1]);
      expect(result.comparison!.metrics.totalRevenue).toBe(1);
      expect(result.comparison!.metrics.totalOrders).toBe(1);
      expect(
        result.comparison!.periodData.find((p) => p.period === '2026-02-28')
          ?.revenue,
      ).toBe(1);
      expect(result.current.metrics.totalRevenue).toBe(110);
      expect(result.current.metrics.totalOrders).toBe(2);
      expect(result.current.metrics.newCustomers).toBe(1);
      expect(
        result.current.periodData.find((p) => p.period === '2026-03-01')
          ?.revenue,
      ).toBe(10);
      expect(
        result.current.periodData.find((p) => p.period === '2026-03-15')
          ?.revenue,
      ).toBe(100);
      expect(
        result.current.periodData.find((p) => p.period === '2026-03-02'),
      ).toEqual({
        period: '2026-03-02',
        newCustomers: 1,
        revenue: 0,
        orders: 0,
        averageOrderValue: 0,
      });
      expect(result.topCustomers[0].totalRevenue).toBe(110);
      expect(result.topCustomers[0].lastOrderDate.toISOString()).toBe(
        '2026-03-15T00:00:00.000Z',
      );
      expect(result.topProducts[0].totalRevenue).toBe(110);
      for (const [groupBy, label] of [
        [GroupByPeriod.WEEK, '2026-10'],
        [GroupByPeriod.MONTH, '2026-03'],
        [GroupByPeriod.QUARTER, '2026-Q1'],
        [GroupByPeriod.YEAR, '2026'],
      ] as const) {
        const grouped = await service.getSalesAnalytics({ ...query, groupBy });
        expect(
          grouped.current.periodData.find((p) => p.period === label)
            ?.newCustomers,
        ).toBe(1);
        expect(
          grouped.current.periodData.reduce(
            (sum, p) => sum + p.newCustomers,
            0,
          ),
        ).toBe(1);
      }
      const pipeline = await service.getSalesPipeline(query);
      expect(pipeline.totalOrders).toBe(2);
      expect(pipeline.totalValue).toBe(110);
      const customerResult = await service.getCustomerAnalytics({
        ...query,
        customerId: customer.id,
      });
      expect(customerResult.totalRevenue).toBe(110);
      expect(customerResult.totalOrders).toBe(2);
      expect(customerResult.firstOrderDate.toISOString()).toBe(
        '2026-03-01T00:00:00.000Z',
      );
      expect(customerResult.lastOrderDate.toISOString()).toBe(
        '2026-03-15T00:00:00.000Z',
      );
      console.info(
        'Business calendar response',
        timezone,
        createHash('sha256')
          .update(JSON.stringify({ result, pipeline, customerResult }))
          .digest('hex'),
      );
    },
  );
});
