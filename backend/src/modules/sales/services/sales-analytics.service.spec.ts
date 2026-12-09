import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SalesAnalyticsService } from './sales-analytics.service';
import { SalesOrder } from '../../../database/entities/sales-order.entity';
import { Payment } from '../../../database/entities/payment.entity';
import { Customer } from '../../../database/entities/customer.entity';
import { SalesOrderItem } from '../../../database/entities/sales-order-item.entity';
import { SalesAnalyticsQueryDto } from '../dto/sales-analytics.dto';
import { SettingsService } from '../../settings/settings.service';
import { createGlobalValidationPipe } from '@/common/validation/global-validation-pipe';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

function makeRepoMock() {
  return {
    createQueryBuilder: (jest.fn as unknown as any)(),
    find: (jest.fn as unknown as any)().mockResolvedValue([]),
    findOne: (jest.fn as unknown as any)().mockResolvedValue(null),
    count: (jest.fn as unknown as any)().mockResolvedValue(0),
  };
}

/**
 * Standalone query-builder mock used by the canonical-params describe blocks.
 * Simpler than makeChainMock (no rawMany defaults) so each test can configure
 * exactly what it needs without noise.
 * Use makeChainMock (in getSalesAnalytics filter propagation) for full-service tests.
 */
function makeChainableQb(rawOneResult: any = {}) {
  const qb: any = {
    where: (jest.fn as unknown as any)().mockReturnThis(),
    andWhere: (jest.fn as unknown as any)().mockReturnThis(),
    leftJoin: (jest.fn as unknown as any)().mockReturnThis(),
    leftJoinAndSelect: (jest.fn as unknown as any)().mockReturnThis(),
    select: (jest.fn as unknown as any)().mockReturnThis(),
    addSelect: (jest.fn as unknown as any)().mockReturnThis(),
    setParameters: (jest.fn as unknown as any)().mockReturnThis(),
    setParameter: (jest.fn as unknown as any)().mockReturnThis(),
    groupBy: (jest.fn as unknown as any)().mockReturnThis(),
    addGroupBy: (jest.fn as unknown as any)().mockReturnThis(),
    orderBy: (jest.fn as unknown as any)().mockReturnThis(),
    addOrderBy: (jest.fn as unknown as any)().mockReturnThis(),
    limit: (jest.fn as unknown as any)().mockReturnThis(),
    take: (jest.fn as unknown as any)().mockReturnThis(),
    getRawMany: (jest.fn as unknown as any)().mockResolvedValue([]),
    getRawOne: (jest.fn as unknown as any)().mockResolvedValue(rawOneResult),
    getMany: (jest.fn as unknown as any)().mockResolvedValue([]),
    getCount: (jest.fn as unknown as any)().mockResolvedValue(0),
  };
  return qb;
}

describe('SalesAnalyticsService', () => {
  let service: SalesAnalyticsService;
  const settingsService = {
    getRegionalSettings: (jest.fn as unknown as any)().mockResolvedValue({
      timezone: 'UTC',
    }),
  };

  beforeEach(async () => {
    settingsService.getRegionalSettings.mockResolvedValue({ timezone: 'UTC' });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesAnalyticsService,
        { provide: getRepositoryToken(SalesOrder), useValue: makeRepoMock() },
        { provide: getRepositoryToken(Payment), useValue: makeRepoMock() },
        { provide: getRepositoryToken(Customer), useValue: makeRepoMock() },
        {
          provide: getRepositoryToken(SalesOrderItem),
          useValue: makeRepoMock(),
        },
        { provide: SettingsService, useValue: settingsService },
      ],
    }).compile();

    service = module.get<SalesAnalyticsService>(SalesAnalyticsService);
  });

  describe('business calendar results', () => {
    beforeEach(() => {
      settingsService.getRegionalSettings.mockResolvedValue({
        timezone: 'Asia/Kuala_Lumpur',
      });
      for (const name of [
        'salesOrderRepository',
        'paymentRepository',
        'customerRepository',
        'salesOrderItemRepository',
      ]) {
        (service as any)[name].createQueryBuilder.mockReturnValue(
          makeChainableQb(),
        );
      }
    });

    it('binds business dates for every order and payment aggregate', async () => {
      const order = makeChainableQb();
      const payment = makeChainableQb();
      const item = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder.mockReturnValue(
        order,
      );
      (service as any).paymentRepository.createQueryBuilder.mockReturnValue(
        payment,
      );
      (
        service as any
      ).salesOrderItemRepository.createQueryBuilder.mockReturnValue(item);
      await service.getSalesAnalytics({
        startDate: d('2026-03-01'),
        endDate: d('2026-03-15'),
        groupBy: 'month',
      } as any);
      expect(order.where).toHaveBeenCalledTimes(4);
      for (const call of order.where.mock.calls) {
        expect(call).toEqual([
          'order.orderDate BETWEEN :startDate AND :endDate',
          { startDate: '2026-03-01', endDate: '2026-03-15' },
        ]);
      }
      expect(payment.where).toHaveBeenCalledWith(
        'payment.paymentDate BETWEEN :startDate AND :endDate',
        { startDate: '2026-03-01', endDate: '2026-03-15' },
      );
      expect(item.where).toHaveBeenCalledWith(
        'order.orderDate BETWEEN :startDate AND :endDate',
        { startDate: '2026-03-01', endDate: '2026-03-15' },
      );
    });

    it('retains new customers in periods without orders', async () => {
      const customers = makeChainableQb();
      customers.getRawMany.mockResolvedValue([
        { period: '2026-03-02', newCustomers: '3' },
      ]);
      (service as any).customerRepository.createQueryBuilder.mockReturnValue(
        customers,
      );
      const result = await service.getSalesAnalytics({
        startDate: d('2026-03-01'),
        endDate: d('2026-03-02'),
        groupBy: 'day',
      } as any);
      expect(result.current.periodData[1]).toEqual({
        period: '2026-03-02',
        newCustomers: 3,
        orders: 0,
        revenue: 0,
        averageOrderValue: 0,
      });
    });

    it.each(['this_week', 'last_week'])(
      'preserves Sunday-start %s presets',
      async (dateRange) => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-18T04:00:00Z'));
        try {
          const result = await service.getSalesAnalytics({
            dateRange,
            groupBy: 'day',
          } as any);
          expect(new Date(result.current.periodStart).toISOString()).toBe(
            dateRange === 'this_week'
              ? '2026-03-14T16:00:00.000Z'
              : '2026-03-07T16:00:00.000Z',
          );
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it.each([
      ['day', '2026-03-31', '2026-04-01', ['2026-03-31', '2026-04-01']],
      ['week', '2025-12-28', '2025-12-29', ['2025-52', '2026-01']],
      ['month', '2026-01-31', '2026-03-01', ['2026-01', '2026-02', '2026-03']],
      ['quarter', '2026-03-31', '2026-04-01', ['2026-Q1', '2026-Q2']],
      ['year', '2025-12-31', '2026-01-01', ['2025', '2026']],
    ])(
      'includes partial %s buckets once',
      async (groupBy, start, end, labels) => {
        const result = await service.getSalesAnalytics({
          startDate: d(start as string),
          endDate: d(end as string),
          groupBy,
        } as any);
        expect(result.current.periodData.map((p) => p.period)).toEqual(labels);
      },
    );

    it.each([
      [
        'America/New_York',
        '2026-03-08',
        '2026-03-09',
        'previous_period',
        '2026-03-06T05:00:00.000Z',
        '2026-03-08T04:59:59.999Z',
      ],
      [
        'America/New_York',
        '2026-11-01',
        '2026-11-02',
        'previous_period',
        '2026-10-30T04:00:00.000Z',
        '2026-11-01T03:59:59.999Z',
      ],
      [
        'Asia/Kuala_Lumpur',
        '2024-03-01',
        '2024-03-31',
        'last_month',
        '2024-01-31T16:00:00.000Z',
        '2024-02-29T15:59:59.999Z',
      ],
      [
        'Asia/Kuala_Lumpur',
        '2024-02-29',
        '2024-02-29',
        'last_year',
        '2023-02-27T16:00:00.000Z',
        '2023-02-28T15:59:59.999Z',
      ],
    ])(
      'compares whole business days in %s for %s..%s with %s',
      async (timezone, start, end, compareWith, expectedStart, expectedEnd) => {
        settingsService.getRegionalSettings.mockResolvedValue({ timezone });
        const result = await service.getSalesAnalytics({
          startDate: d(start),
          endDate: d(end),
          groupBy: 'day',
          compareWith,
        } as any);
        expect(new Date(result.comparison!.periodStart).toISOString()).toBe(
          expectedStart,
        );
        expect(new Date(result.comparison!.periodEnd).toISOString()).toBe(
          expectedEnd,
        );
      },
    );

    it('uses the business month for presets', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-03-15T04:00:00Z'));
      try {
        const result = await service.getSalesAnalytics({
          dateRange: 'this_month',
          groupBy: 'month',
          compareWith: 'last_month',
        } as any);
        expect(new Date(result.current.periodStart).toISOString()).toBe(
          '2026-02-28T16:00:00.000Z',
        );
        expect(result.current.periodData.map((p) => p.period)).toEqual([
          '2026-03',
        ]);
        expect(new Date(result.comparison!.periodStart).toISOString()).toBe(
          '2026-01-31T16:00:00.000Z',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('preserves custom business dates and whole previous days', async () => {
      const query = await createGlobalValidationPipe().transform(
        {
          startDate: '2026-03-01',
          endDate: '2026-03-02',
          groupBy: 'day',
          compareWith: 'previous_period',
        },
        { type: 'query', metatype: SalesAnalyticsQueryDto },
      );
      const result = await service.getSalesAnalytics(query);
      expect(new Date(result.current.periodStart).toISOString()).toBe(
        '2026-02-28T16:00:00.000Z',
      );
      expect(new Date(result.current.periodEnd).toISOString()).toBe(
        '2026-03-02T15:59:59.999Z',
      );
      expect(result.current.periodData.map((p) => p.period)).toEqual([
        '2026-03-01',
        '2026-03-02',
      ]);
      expect(new Date(result.comparison!.periodEnd).toISOString()).toBe(
        '2026-02-28T15:59:59.999Z',
      );
      expect(new Date(result.comparison!.periodStart).toISOString()).toBe(
        '2026-02-26T16:00:00.000Z',
      );
    });
  });

  describe('computeComparePeriod', () => {
    describe('previous_period', () => {
      it('returns window of same day count ending day before start', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-03-01'),
          d('2026-03-31'),
          'previous_period',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2026-01-29',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2026-02-28');
      });

      it('handles 28-day window (non-leap Feb)', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-02-01'),
          d('2026-02-28'),
          'previous_period',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2026-01-04',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2026-01-31');
      });

      it('handles single-day window', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-03-15'),
          d('2026-03-15'),
          'previous_period',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2026-03-14',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2026-03-14');
      });
    });

    describe('last_month', () => {
      it('subtracts one calendar month from start and end independently', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-03-01'),
          d('2026-03-31'),
          'last_month',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2026-02-01',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2026-02-28');
      });

      it('handles range spanning a month boundary', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-01-28'),
          d('2026-02-03'),
          'last_month',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2025-12-28',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2026-01-03');
      });
    });

    describe('last_year', () => {
      it('returns same date one year back', () => {
        const result = (service as any).computeComparePeriod(
          d('2026-03-01'),
          d('2026-03-31'),
          'last_year',
        );
        expect(result.compareStart.toISOString().slice(0, 10)).toBe(
          '2025-03-01',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2025-03-31');
      });

      it('clamps Feb 29 to Feb 28 in non-leap year', () => {
        const result = (service as any).computeComparePeriod(
          d('2024-02-01'),
          d('2024-02-29'),
          'last_year',
        );
        expect(result.compareEnd.toISOString().slice(0, 10)).toBe('2023-02-28');
      });
    });
  });

  describe('getSalesAnalytics', () => {
    beforeEach(() => {
      jest.spyOn(service as any, 'calculateSalesMetrics').mockResolvedValue({
        totalRevenue: 100,
        totalOrders: 10,
        newCustomers: 2,
        averageOrderValue: 10,
        conversionRate: 50,
        paidInvoicesAmount: 80,
        pendingInvoicesAmount: 20,
        overdueInvoicesAmount: 0,
        completedOrders: 5,
        confirmedOrders: 5,
        draftOrders: 0,
      });
      jest.spyOn(service as any, 'getPeriodData').mockResolvedValue([
        {
          period: '2026-03',
          revenue: 100,
          orders: 10,
          newCustomers: 2,
          averageOrderValue: 10,
        },
      ]);
      jest.spyOn(service as any, 'getTopCustomers').mockResolvedValue([]);
      jest.spyOn(service as any, 'getTopProducts').mockResolvedValue([]);
    });

    it('returns comparison block when compareWith is set', async () => {
      jest.spyOn(service as any, 'computeComparePeriod').mockReturnValue({
        compareStart: d('2026-02-01'),
        compareEnd: d('2026-02-28'),
      });

      const result = await service.getSalesAnalytics({
        dateRange: 'this_month' as any,
        compareWith: 'last_month',
      } as any);

      expect(result.current).toBeDefined();
      expect(result.current.metrics).toBeDefined();
      expect(result.comparison).toBeDefined();
      expect(result.topCustomers).toBeDefined();
      expect(result.topProducts).toBeDefined();
      expect(settingsService.getRegionalSettings).toHaveBeenCalled();
    });

    it('omits comparison block when compareWith is not set', async () => {
      const result = await service.getSalesAnalytics({
        dateRange: 'this_month' as any,
      } as any);

      expect(result.current).toBeDefined();
      expect(result.comparison).toBeUndefined();
    });
  });

  describe('SalesAnalyticsQueryDto validation', () => {
    it('accepts fulfillmentStatus=fulfilled without validation error', () => {
      const dto = new SalesAnalyticsQueryDto();
      dto.fulfillmentStatus = 'fulfilled';

      expect(dto.fulfillmentStatus).toBe('fulfilled');
    });

    it('accepts paymentStatus=unpaid without validation error', () => {
      const dto = new SalesAnalyticsQueryDto();
      dto.paymentStatus = 'unpaid';

      expect(dto.paymentStatus).toBe('unpaid');
    });

    it('accepts fulfillmentStatus=fulfilled as valid canonical value', async () => {
      const { plainToInstance } = await import('class-transformer');
      const { validate } = await import('class-validator');
      const dto = plainToInstance(SalesAnalyticsQueryDto, {
        fulfillmentStatus: 'fulfilled',
      });
      const errors = await validate(dto);

      expect(
        errors.filter((e) => e.property === 'fulfillmentStatus'),
      ).toHaveLength(0);
      expect(dto.fulfillmentStatus).toBe('fulfilled');
    });

    it('accepts paymentStatus=paid as valid canonical value', async () => {
      const { plainToInstance } = await import('class-transformer');
      const { validate } = await import('class-validator');
      const dto = plainToInstance(SalesAnalyticsQueryDto, {
        paymentStatus: 'paid',
      });
      const errors = await validate(dto);

      expect(errors.filter((e) => e.property === 'paymentStatus')).toHaveLength(
        0,
      );
      expect(dto.paymentStatus).toBe('paid');
    });

    it('rejects paymentStatus=invalid', async () => {
      const { plainToInstance } = await import('class-transformer');
      const { validate } = await import('class-validator');
      const { SalesAnalyticsQueryDto } =
        await import('../dto/sales-analytics.dto');
      const dto = plainToInstance(SalesAnalyticsQueryDto, {
        paymentStatus: 'invalid',
      });
      const errors = await validate(dto);

      expect(errors.filter((e) => e.property === 'paymentStatus')).toHaveLength(
        1,
      );
    });
  });

  describe('getPeriodData filter propagation', () => {
    function makeQbChain() {
      const qb: any = {};
      qb.where = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.andWhere = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.leftJoin = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.select = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.groupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.orderBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.getRawMany = (jest.fn as unknown as any)().mockResolvedValue([]);
      return qb;
    }

    function makeCustomerQbChain() {
      const qb: any = {};
      qb.where = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.select = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.groupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.orderBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.getRawMany = (jest.fn as unknown as any)().mockResolvedValue([]);
      return qb;
    }

    const start = new Date('2026-03-01T00:00:00.000Z');
    const end = new Date('2026-03-31T23:59:59.999Z');

    it('applies customerId filter when provided', async () => {
      const qb = makeQbChain();
      const customerQb = makeCustomerQbChain();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerQb);

      await (service as any).getPeriodData(start, end, 'month', {
        customerId: 'cust-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.customerId = :customerId',
        {
          customerId: 'cust-1',
        },
      );
    });

    it('applies salesRepId filter when provided', async () => {
      const qb = makeQbChain();
      const customerQb = makeCustomerQbChain();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerQb);

      await (service as any).getPeriodData(start, end, 'month', {
        salesRepId: 'rep-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdByUserId = :salesRepId',
        {
          salesRepId: 'rep-1',
        },
      );
    });

    it('applies no extra andWhere calls when query has no filters', async () => {
      const qb = makeQbChain();
      const customerQb = makeCustomerQbChain();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerQb);

      await (service as any).getPeriodData(start, end, 'month', {});

      const andWhereCalls = qb.andWhere.mock.calls.map(
        (c: any[]) => c[0] as string,
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('customerId'),
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('salesRepId'),
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('paymentStatus'),
      );
    });
  });

  describe('getTopCustomers filter propagation', () => {
    function makeQbChain() {
      const qb: any = {};
      qb.leftJoin = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.where = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.andWhere = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.select = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.groupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.addGroupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.orderBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.limit = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.getRawMany = (jest.fn as unknown as any)().mockResolvedValue([]);
      return qb;
    }

    const start = new Date('2026-03-01T00:00:00.000Z');
    const end = new Date('2026-03-31T23:59:59.999Z');

    it('applies salesRepId filter when provided', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopCustomers(start, end, 10, {
        salesRepId: 'rep-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdByUserId = :salesRepId',
        {
          salesRepId: 'rep-1',
        },
      );
    });

    it('does not add salesRepId andWhere when not provided', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopCustomers(start, end, 10, {});

      const andWhereCalls = qb.andWhere.mock.calls.map(
        (c: any[]) => c[0] as string,
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('salesRepId'),
      );
    });
  });

  describe('getTopProducts filter propagation', () => {
    function makeQbChain() {
      const qb: any = {};
      qb.leftJoin = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.where = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.andWhere = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.select = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.groupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.addGroupBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.orderBy = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.limit = (jest.fn as unknown as any)().mockReturnValue(qb);
      qb.getRawMany = (jest.fn as unknown as any)().mockResolvedValue([]);
      return qb;
    }

    const start = new Date('2026-03-01T00:00:00.000Z');
    const end = new Date('2026-03-31T23:59:59.999Z');

    it('applies customerId filter when provided', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopProducts(start, end, 10, {
        customerId: 'cust-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.customerId = :customerId',
        {
          customerId: 'cust-1',
        },
      );
    });

    it('applies salesRepId filter when provided', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopProducts(start, end, 10, {
        salesRepId: 'rep-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdByUserId = :salesRepId',
        {
          salesRepId: 'rep-1',
        },
      );
    });

    it('applies both customerId and salesRepId when both provided', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopProducts(start, end, 10, {
        customerId: 'cust-1',
        salesRepId: 'rep-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.customerId = :customerId',
        {
          customerId: 'cust-1',
        },
      );
      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.createdByUserId = :salesRepId',
        {
          salesRepId: 'rep-1',
        },
      );
    });

    it('applies no extra andWhere calls when query has no filters', async () => {
      const qb = makeQbChain();
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopProducts(start, end, 10, {});

      const andWhereCalls = qb.andWhere.mock.calls.map(
        (c: any[]) => c[0] as string,
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('customerId'),
      );
      expect(andWhereCalls).not.toContain(
        expect.stringContaining('salesRepId'),
      );
    });
  });

  describe('fillPeriodGaps', () => {
    const zero = {
      revenue: 0,
      orders: 0,
      newCustomers: 0,
      averageOrderValue: 0,
    };

    describe('day groupBy', () => {
      it('fills missing days with zeros', () => {
        const start = new Date('2026-03-01T00:00:00.000Z');
        const end = new Date('2026-03-05T23:59:59.999Z');
        const sparse = [
          {
            period: '2026-03-01',
            revenue: 100,
            orders: 2,
            newCustomers: 1,
            averageOrderValue: 50,
          },
          {
            period: '2026-03-05',
            revenue: 200,
            orders: 3,
            newCustomers: 0,
            averageOrderValue: 66.67,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'day',
        );

        expect(result).toHaveLength(5);
        expect(result[0]).toEqual({
          period: '2026-03-01',
          revenue: 100,
          orders: 2,
          newCustomers: 1,
          averageOrderValue: 50,
        });
        expect(result[1]).toEqual({ period: '2026-03-02', ...zero });
        expect(result[2]).toEqual({ period: '2026-03-03', ...zero });
        expect(result[3]).toEqual({ period: '2026-03-04', ...zero });
        expect(result[4]).toEqual({
          period: '2026-03-05',
          revenue: 200,
          orders: 3,
          newCustomers: 0,
          averageOrderValue: 66.67,
        });
      });

      it('handles empty DB result - all zeros', () => {
        const start = new Date('2026-03-01T00:00:00.000Z');
        const end = new Date('2026-03-03T23:59:59.999Z');

        const result = (service as any).fillPeriodGaps([], start, end, 'day');

        expect(result).toHaveLength(3);
        result.forEach((r: any) => expect(r).toMatchObject(zero));
      });

      it('handles single-day range with one order', () => {
        const start = new Date('2026-03-15T00:00:00.000Z');
        const end = new Date('2026-03-15T23:59:59.999Z');
        const sparse = [
          {
            period: '2026-03-15',
            revenue: 50,
            orders: 1,
            newCustomers: 0,
            averageOrderValue: 50,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'day',
        );

        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({
          period: '2026-03-15',
          revenue: 50,
          orders: 1,
          newCustomers: 0,
          averageOrderValue: 50,
        });
      });
    });

    describe('week groupBy', () => {
      it('fills missing weeks with zeros', () => {
        const start = new Date('2026-03-02T00:00:00.000Z');
        const end = new Date('2026-03-22T23:59:59.999Z');
        const sparse = [
          {
            period: '2026-11',
            revenue: 100,
            orders: 2,
            newCustomers: 0,
            averageOrderValue: 50,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'week',
        );

        expect(result).toHaveLength(3);
        expect(result[0]).toEqual({ period: '2026-10', ...zero });
        expect(result[1]).toEqual({
          period: '2026-11',
          revenue: 100,
          orders: 2,
          newCustomers: 0,
          averageOrderValue: 50,
        });
        expect(result[2]).toEqual({ period: '2026-12', ...zero });
      });
    });

    describe('month groupBy', () => {
      it('fills missing months with zeros', () => {
        const start = new Date('2026-01-01T00:00:00.000Z');
        const end = new Date('2026-03-31T23:59:59.999Z');
        const sparse = [
          {
            period: '2026-02',
            revenue: 500,
            orders: 5,
            newCustomers: 2,
            averageOrderValue: 100,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'month',
        );

        expect(result).toHaveLength(3);
        expect(result[0]).toEqual({ period: '2026-01', ...zero });
        expect(result[1]).toEqual({
          period: '2026-02',
          revenue: 500,
          orders: 5,
          newCustomers: 2,
          averageOrderValue: 100,
        });
        expect(result[2]).toEqual({ period: '2026-03', ...zero });
      });
    });

    describe('quarter groupBy', () => {
      it('fills missing quarters with zeros', () => {
        const start = new Date('2026-01-01T00:00:00.000Z');
        const end = new Date('2026-06-30T23:59:59.999Z');
        const sparse = [
          {
            period: '2026-Q1',
            revenue: 1000,
            orders: 10,
            newCustomers: 3,
            averageOrderValue: 100,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'quarter',
        );

        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
          period: '2026-Q1',
          revenue: 1000,
          orders: 10,
          newCustomers: 3,
          averageOrderValue: 100,
        });
        expect(result[1]).toEqual({ period: '2026-Q2', ...zero });
      });
    });

    describe('year groupBy', () => {
      it('fills missing years with zeros', () => {
        const start = new Date('2025-01-01T00:00:00.000Z');
        const end = new Date('2026-12-31T23:59:59.999Z');
        const sparse = [
          {
            period: '2025',
            revenue: 5000,
            orders: 50,
            newCustomers: 10,
            averageOrderValue: 100,
          },
        ];

        const result = (service as any).fillPeriodGaps(
          sparse,
          start,
          end,
          'year',
        );

        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
          period: '2025',
          revenue: 5000,
          orders: 50,
          newCustomers: 10,
          averageOrderValue: 100,
        });
        expect(result[1]).toEqual({ period: '2026', ...zero });
      });
    });
  });

  describe('getSalesAnalytics filter propagation', () => {
    function makeChainMock(rawOne: object = {}, rawMany: object[] = []) {
      const chain: any = {
        where: (jest.fn as unknown as any)().mockReturnThis(),
        andWhere: (jest.fn as unknown as any)().mockReturnThis(),
        select: (jest.fn as unknown as any)().mockReturnThis(),
        addSelect: (jest.fn as unknown as any)().mockReturnThis(),
        leftJoin: (jest.fn as unknown as any)().mockReturnThis(),
        groupBy: (jest.fn as unknown as any)().mockReturnThis(),
        addGroupBy: (jest.fn as unknown as any)().mockReturnThis(),
        orderBy: (jest.fn as unknown as any)().mockReturnThis(),
        limit: (jest.fn as unknown as any)().mockReturnThis(),
        setParameters: (jest.fn as unknown as any)().mockReturnThis(),
        setParameter: (jest.fn as unknown as any)().mockReturnThis(),
        getRawOne: (jest.fn as unknown as any)().mockResolvedValue({
          totalRevenue: '0',
          totalOrders: '0',
          averageOrderValue: '0',
          completedOrders: '0',
          confirmedOrders: '0',
          draftOrders: '0',
          paidInvoicesAmount: '0',
          pendingInvoicesAmount: '0',
          overdueInvoicesAmount: '0',
          ...rawOne,
        }),
        getRawMany: (jest.fn as unknown as any)().mockResolvedValue(rawMany),
        getCount: (jest.fn as unknown as any)().mockResolvedValue(0),
      };

      return chain;
    }

    it('applies fulfillmentStatus filter to orderQuery in calculateSalesMetrics', async () => {
      const orderChain = makeChainMock();
      const customerChain = makeChainMock();
      const paymentChain = makeChainMock();

      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(orderChain);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerChain);
      (service as any).paymentRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(paymentChain);
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(makeChainMock({}, []));

      await service.getSalesAnalytics({
        fulfillmentStatus: 'fulfilled',
        dateRange: undefined,
      } as any);

      expect(orderChain.andWhere).toHaveBeenCalledWith(
        'order.isFulfilled = :isFulfilled',
        {
          isFulfilled: true,
        },
      );
    });

    it('applies fulfillmentStatus filter to getPeriodData orderQuery', async () => {
      const orderChain = makeChainMock({}, []);
      const customerChain = makeChainMock({}, []);
      const paymentChain = makeChainMock();

      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(orderChain);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerChain);
      (service as any).paymentRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(paymentChain);
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(makeChainMock({}, []));

      await service.getSalesAnalytics({
        fulfillmentStatus: 'unfulfilled',
        dateRange: undefined,
      } as any);

      const calls = orderChain.andWhere.mock.calls.filter(
        (args: any[]) => args[0] === 'order.isFulfilled = :isFulfilled',
      );
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });

    it('applies fulfillmentStatus filter to getTopCustomers orderQuery', async () => {
      const orderChain = makeChainMock({}, []);
      const customerChain = makeChainMock({}, []);
      const paymentChain = makeChainMock();

      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(orderChain);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(customerChain);
      (service as any).paymentRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(paymentChain);
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(makeChainMock({}, []));

      await service.getSalesAnalytics({
        fulfillmentStatus: 'fulfilled',
        dateRange: undefined,
      } as any);

      const orderCalls = orderChain.andWhere.mock.calls.filter(
        (args: any[]) => args[0] === 'order.isFulfilled = :isFulfilled',
      );
      expect(orderCalls.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('paymentStatus filter', () => {
    const start = new Date('2026-03-01T00:00:00.000Z');
    const end = new Date('2026-03-31T23:59:59.999Z');

    it('applies the stored paymentStatus column in getPeriodData', async () => {
      const qb = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getPeriodData(start, end, 'month', {
        paymentStatus: 'paid',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: 'PAID',
        },
      );
    });

    it('applies paymentStatus in getTopCustomers', async () => {
      const qb = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopCustomers(start, end, 10, {
        paymentStatus: 'paid',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: 'PAID',
        },
      );
    });

    it('applies paymentStatus in getTopProducts', async () => {
      const qb = makeChainableQb();
      (service as any).salesOrderItemRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopProducts(start, end, 10, {
        paymentStatus: 'paid',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: 'PAID',
        },
      );
    });

    it.each([
      ['unpaid', 'UNPAID'],
      ['partial', 'PARTIAL'],
      ['paid', 'PAID'],
      ['overpaid', 'OVERPAID'],
    ])('maps DTO value %s to enum %s', async (input, expected) => {
      const qb = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getPeriodData(start, end, 'month', {
        paymentStatus: input,
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: expected,
        },
      );
    });

    it('applies customerId in getTopCustomers (previously missing)', async () => {
      const qb = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getTopCustomers(start, end, 10, {
        customerId: 'cust-1',
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.customerId = :customerId',
        {
          customerId: 'cust-1',
        },
      );
    });

    it('applies paymentStatus to both metrics builders', async () => {
      const orderQb = makeChainableQb({
        totalRevenue: '0',
        totalOrders: '0',
        averageOrderValue: '0',
        completedOrders: '0',
        confirmedOrders: '0',
        draftOrders: '0',
      });
      const fulfilledQb = makeChainableQb({
        paidInvoicesAmount: '0',
        pendingInvoicesAmount: '0',
        overdueInvoicesAmount: '0',
      });

      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )()
        .mockReturnValueOnce(orderQb)
        .mockReturnValueOnce(fulfilledQb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(makeChainableQb());
      (service as any).paymentRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(makeChainableQb());

      await (service as any).calculateSalesMetrics(start, end, {
        paymentStatus: 'paid',
      });

      expect(orderQb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: 'PAID',
        },
      );
      expect(fulfilledQb.andWhere).toHaveBeenCalledWith(
        'order.paymentStatus = :paymentStatus',
        {
          paymentStatus: 'PAID',
        },
      );
    });

    it('forwards the query to both comparison-period calls', async () => {
      const query: any = {
        dateRange: 'this_month',
        groupBy: 'day',
        compareWith: 'previous_period',
        paymentStatus: 'paid',
      };

      const metricsSpy = jest
        .spyOn(service as any, 'calculateSalesMetrics')
        .mockResolvedValue({} as any);
      const periodSpy = jest
        .spyOn(service as any, 'getPeriodData')
        .mockResolvedValue([] as any);
      jest
        .spyOn(service as any, 'getTopCustomers')
        .mockResolvedValue([] as any);
      jest.spyOn(service as any, 'getTopProducts').mockResolvedValue([] as any);

      await service.getSalesAnalytics(query);

      expect(metricsSpy).toHaveBeenCalledTimes(2);
      expect(periodSpy).toHaveBeenCalledTimes(2);

      expect(metricsSpy.mock.calls[1][2]).toBe(query);
      expect(periodSpy.mock.calls[1][3]).toBe(query);
    });

    it('emits no payment predicate when paymentStatus is absent', async () => {
      const qb = makeChainableQb();
      (service as any).salesOrderRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);
      (service as any).customerRepository.createQueryBuilder = (
        jest.fn as unknown as any
      )().mockReturnValue(qb);

      await (service as any).getPeriodData(start, end, 'month', {
        customerId: 'cust-1',
      });

      const calls = qb.andWhere.mock.calls.map((c: any[]) => c[0]);
      expect(calls).not.toContain('order.paymentStatus = :paymentStatus');
    });
  });
});
