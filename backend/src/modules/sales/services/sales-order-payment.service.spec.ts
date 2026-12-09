import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { SalesOrderPaymentService } from './sales-order-payment.service';
import {
  SalesOrder,
  SalesOrderStatus,
  SalesOrderPaymentStatus,
} from '../../../database/entities/sales-order.entity';
import { SalesOrderPayment } from '../../../database/entities/sales-order-payment.entity';
import { PaymentMethodEntity } from '../../../database/entities/payment-method.entity';
import { AuditLogService } from '../../audit-logs/services';
import { ACCOUNTING_POSTING_PORT } from '../../../common/accounting-posting/accounting-posting.port';
import type { AccountingPostingPort } from '../../../common/accounting-posting/accounting-posting.port';

const mockOrder = (overrides: Partial<SalesOrder> = {}): SalesOrder =>
  ({
    id: 'order-1',
    orderNumber: 'SO-000001',
    status: SalesOrderStatus.DRAFT,
    paymentStatus: SalesOrderPaymentStatus.UNPAID,
    totalAmount: '1000.0000',
    customerId: 'customer-1',
    ...overrides,
  }) as SalesOrder;

const mockMethod = (
  overrides: Partial<PaymentMethodEntity> = {},
): PaymentMethodEntity =>
  ({
    id: 'method-1',
    isActive: true,
    accountingChannel: 'BANK',
    ...overrides,
  }) as PaymentMethodEntity;

describe('SalesOrderPaymentService', () => {
  let service: SalesOrderPaymentService;
  let orderRepo: any;
  let paymentRepo: any;
  let methodRepo: any;
  let auditLogService: any;
  let dataSource: any;
  let accountingPort: any;

  const buildMockManager = (
    paymentRecordsAfterSave: SalesOrderPayment[] = [],
    update = (jest.fn as unknown as any)().mockResolvedValue(undefined),
    order: SalesOrder = mockOrder(),
    paymentRecordsBeforeSave?: SalesOrderPayment[],
  ): EntityManager => {
    let findCall = 0;
    return {
      getRepository: (jest.fn as unknown as any)().mockImplementation(
        (entity) => {
          if (entity === SalesOrderPayment) {
            return {
              create: (jest.fn as unknown as any)().mockImplementation(
                (data) => data,
              ),
              save: (jest.fn as unknown as any)().mockImplementation((data) =>
                Promise.resolve({ id: 'payment-new', ...data }),
              ),
              // The pre-write array applies ONLY when explicitly supplied. With the
              // argument omitted, every call returns paymentRecordsAfterSave —
              // byte-for-byte the previous behavior — so existing callers are
              // unaffected. Note `undefined` (omitted) and `[]` (an explicit empty
              // pre-write state) are deliberately different: `[]` is a real fixture
              // meaning "no payments yet", used by the batch-rejection test.
              find: (jest.fn as unknown as any)().mockImplementation(() => {
                const isFirst = findCall === 0;
                findCall += 1;
                return Promise.resolve(
                  isFirst && paymentRecordsBeforeSave !== undefined
                    ? paymentRecordsBeforeSave
                    : paymentRecordsAfterSave,
                );
              }),
            };
          }
          if (entity === SalesOrder) {
            return {
              update,
              findOne: (jest.fn as unknown as any)().mockResolvedValue(order),
            };
          }
          return {};
        },
      ),
    } as any;
  };

  beforeEach(async () => {
    dataSource = { transaction: (jest.fn as unknown as any)() } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesOrderPaymentService,
        {
          provide: getRepositoryToken(SalesOrder),
          useValue: {
            findOne: (jest.fn as unknown as any)(),
            save: (jest.fn as unknown as any)(),
          },
        },
        {
          provide: getRepositoryToken(SalesOrderPayment),
          useValue: {
            find: (jest.fn as unknown as any)(),
            create: (jest.fn as unknown as any)(),
            save: (jest.fn as unknown as any)(),
          },
        },
        {
          provide: getRepositoryToken(PaymentMethodEntity),
          useValue: { findOne: (jest.fn as unknown as any)() },
        },
        {
          provide: AuditLogService,
          useValue: { log: (jest.fn as unknown as any)() },
        },
        {
          provide: ACCOUNTING_POSTING_PORT,
          useValue: {
            postSalesPayment: (jest.fn as unknown as any)(),
            postSalesRefund: (jest.fn as unknown as any)(),
          },
        },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get(SalesOrderPaymentService);
    orderRepo = module.get(getRepositoryToken(SalesOrder));
    paymentRepo = module.get(getRepositoryToken(SalesOrderPayment));
    methodRepo = module.get(getRepositoryToken(PaymentMethodEntity));
    auditLogService = module.get(AuditLogService);
    accountingPort = module.get(ACCOUNTING_POSTING_PORT);
  });

  describe('computePaymentStatus', () => {
    it('returns UNPAID when no payments', () => {
      expect(service.computePaymentStatus([], '1000.0000')).toBe(
        SalesOrderPaymentStatus.UNPAID,
      );
    });

    it('returns UNPAID when net paid is negative (over-refunded edge case)', () => {
      const records = [{ amount: '-100.0000' }] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.UNPAID,
      );
    });

    it('returns PARTIAL when net paid < total', () => {
      const records = [{ amount: '400.0000' }] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.PARTIAL,
      );
    });

    it('returns PAID when net paid = total (exact)', () => {
      const records = [{ amount: '1000.0000' }] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.PAID,
      );
    });

    it('returns PAID for three partial payments totalling the exact amount (floating-point tolerance)', () => {
      // 333.33 + 333.33 + 333.34 = 1000.00 but floating-point may drift
      const records = [
        { amount: '333.3300' },
        { amount: '333.3300' },
        { amount: '333.3400' },
      ] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.PAID,
      );
    });

    it('returns OVERPAID when net paid > total', () => {
      const records = [{ amount: '1200.0000' }] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.OVERPAID,
      );
    });

    it('returns UNPAID after full payment + full refund', () => {
      const records = [
        { amount: '1000.0000' },
        { amount: '-1000.0000' },
      ] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.UNPAID,
      );
    });

    it('returns PARTIAL after partial refund', () => {
      const records = [
        { amount: '1000.0000' },
        { amount: '-400.0000' },
      ] as SalesOrderPayment[];
      expect(service.computePaymentStatus(records, '1000.0000')).toBe(
        SalesOrderPaymentStatus.PARTIAL,
      );
    });
  });

  describe('reconcileOrderState', () => {
    // Helper: build a transaction manager whose SalesOrderPayment repo returns `payments`
    // and whose SalesOrder repo captures the update() call.
    function mockTxManager(payments: { amount: string }[], order: SalesOrder) {
      const captured: { update?: any } = {};
      const manager = {
        getRepository: (entity: any) => {
          if (entity === SalesOrderPayment) {
            return {
              find: (jest.fn as unknown as any)().mockResolvedValue(payments),
            };
          }
          // SalesOrder repo
          return {
            findOne: (jest.fn as unknown as any)().mockResolvedValue(order),
            update: (jest.fn as unknown as any)().mockImplementation(
              (_id, patch) => {
                captured.update = patch;
                return Promise.resolve();
              },
            ),
          };
        },
      } as unknown as EntityManager;
      return { manager, captured };
    }

    it('demotes READY -> DRAFT + PARTIAL when total rises above amount paid', async () => {
      const order = {
        id: 'o1',
        status: SalesOrderStatus.READY,
        totalAmount: '200.0000',
        paidAmount: '100.0000',
      } as SalesOrder;
      const { manager, captured } = mockTxManager(
        [{ amount: '100.0000' }],
        order,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.reconcileOrderState('o1');

      expect(captured.update.paymentStatus).toBe(
        SalesOrderPaymentStatus.PARTIAL,
      );
      expect(captured.update.balanceDue).toBe('100.0000');
      expect(captured.update.status).toBe(SalesOrderStatus.DRAFT);
    });

    it('keeps DRAFT and yields OVERPAID when total drops below amount paid', async () => {
      const order = {
        id: 'o2',
        status: SalesOrderStatus.DRAFT,
        totalAmount: '50.0000',
        paidAmount: '100.0000',
      } as SalesOrder;
      const { manager, captured } = mockTxManager(
        [{ amount: '100.0000' }],
        order,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.reconcileOrderState('o2');

      expect(captured.update.paymentStatus).toBe(
        SalesOrderPaymentStatus.OVERPAID,
      );
      expect(order.status).toBe(SalesOrderStatus.DRAFT);
    });

    it('demotes READY -> DRAFT + OVERPAID when an extra payment tips into overpayment', async () => {
      const order = {
        id: 'o-over',
        status: SalesOrderStatus.READY,
        totalAmount: '100.0000',
        paidAmount: '100.0000',
      } as SalesOrder;
      const { manager, captured } = mockTxManager(
        [{ amount: '120.0000' }],
        order,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.reconcileOrderState('o-over');

      expect(captured.update.paymentStatus).toBe(
        SalesOrderPaymentStatus.OVERPAID,
      );
      expect(captured.update.status).toBe(SalesOrderStatus.DRAFT);
    });

    it('reuses a provided transaction manager (no new transaction) and locks the order', async () => {
      const order = {
        id: 'o3',
        status: SalesOrderStatus.DRAFT,
        totalAmount: '80.0000',
        paidAmount: '80.0000',
      } as SalesOrder;
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(order);
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = {
        getRepository: (entity: any) => {
          if (entity === SalesOrderPayment)
            return {
              find: (jest.fn as unknown as any)().mockResolvedValue([
                { amount: '80.0000' },
              ]),
            };
          return { findOne, update };
        },
      } as unknown as EntityManager;

      await service.reconcileOrderState('o3', manager);

      // Must NOT start its own transaction when a manager is supplied.
      expect(dataSource.transaction as any).not.toHaveBeenCalled();
      // Reads the order through the manager with a write lock.
      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'o3' },
          lock: { mode: 'pessimistic_write' },
        }),
      );
      expect(update).toHaveBeenCalled();
    });
  });

  describe('recordPayment', () => {
    it('lock-reads the order through the transaction manager (pessimistic_write)', async () => {
      const order = mockOrder({ status: SalesOrderStatus.DRAFT });
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(order);
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) => {
            if (entity === SalesOrderPayment) {
              return {
                create: (jest.fn as unknown as any)().mockImplementation(
                  (d) => d,
                ),
                save: (jest.fn as unknown as any)().mockImplementation((d) =>
                  Promise.resolve({ id: 'p1', ...d }),
                ),
                find: (jest.fn as unknown as any)().mockResolvedValue([]),
              };
            }
            return { findOne, update };
          },
        ),
      } as unknown as EntityManager;
      methodRepo.findOne.mockResolvedValue(mockMethod());
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment('order-1', {
        amount: '1000.0000',
        paymentMethodId: 'method-1',
        paymentDate: new Date(),
      } as any);

      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'order-1' },
          lock: { mode: 'pessimistic_write' },
        }),
      );
    });

    it('throws ConflictException in-lock when the order is no longer DRAFT', async () => {
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(
        mockOrder({ status: SalesOrderStatus.READY }),
      );
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) =>
            entity === SalesOrderPayment
              ? {
                  create: (jest.fn as unknown as any)(),
                  save: (jest.fn as unknown as any)(),
                  find: (jest.fn as unknown as any)(),
                }
              : { findOne, update: (jest.fn as unknown as any)() },
        ),
      } as unknown as EntityManager;
      methodRepo.findOne.mockResolvedValue(mockMethod());
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayment('order-1', {
          amount: '100.0000',
          paymentMethodId: 'method-1',
          paymentDate: new Date(),
        } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException when order not found', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [],
        (jest.fn as unknown as any)(),
        null as any,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );
      await expect(
        service.recordPayment('order-1', {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException when order is not DRAFT', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [],
        (jest.fn as unknown as any)(),
        mockOrder({ status: SalesOrderStatus.FULFILLED }),
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );
      await expect(
        service.recordPayment('order-1', {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException for non-positive amount', async () => {
      await expect(
        service.recordPayment('order-1', {
          paymentMethodId: 'method-1',
          amount: '0.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when payment method not found', async () => {
      orderRepo.findOne.mockResolvedValue(mockOrder());
      methodRepo.findOne.mockResolvedValue(null);
      await expect(
        service.recordPayment('order-1', {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates payment record inside a transaction and updates paymentStatus', async () => {
      const order = mockOrder();
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());

      const mockManager = buildMockManager(
        [{ id: 'payment-new', amount: '1000.0000' }] as SalesOrderPayment[],
        (jest.fn as unknown as any)(),
        mockOrder(),
        [] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await service.recordPayment('order-1', {
        paymentMethodId: 'method-1',
        amount: '1000.0000',
        paymentDate: '2026-01-01',
      });

      expect(dataSource.transaction).toHaveBeenCalled();
      expect(auditLogService.log).toHaveBeenCalledWith(
        'CREATE',
        'SalesOrderPayment',
        expect.any(String),
        expect.objectContaining({
          newValues: expect.objectContaining({ amount: '1000.0000' }),
        }),
      );
    });

    it('passes userId and username to audit log', async () => {
      const order = mockOrder();
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());

      const mockManager = buildMockManager([
        { id: 'payment-new', amount: '500.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await service.recordPayment(
        'order-1',
        {
          paymentMethodId: 'method-1',
          amount: '500.0000',
          paymentDate: '2026-01-01',
        },
        'user-abc',
        'alice',
      );

      expect(auditLogService.log).toHaveBeenCalledWith(
        'CREATE',
        'SalesOrderPayment',
        expect.any(String),
        expect.objectContaining({ userId: 'user-abc', username: 'alice' }),
      );
    });

    it('persists paidAmount and balanceDue (partial payment)', async () => {
      const order = mockOrder({ totalAmount: '1000.0000' });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());

      const updateSpy = (jest.fn as unknown as any)().mockResolvedValue(
        undefined,
      );
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) => {
            if (entity === SalesOrderPayment) {
              return {
                create: (jest.fn as unknown as any)().mockImplementation(
                  (d) => d,
                ),
                save: (jest.fn as unknown as any)().mockImplementation((d) =>
                  Promise.resolve({ id: 'p1', ...d }),
                ),
                find: (jest.fn as unknown as any)().mockResolvedValue([
                  { amount: '400.0000' },
                ] as SalesOrderPayment[]),
              };
            }
            if (entity === SalesOrder)
              return {
                update: updateSpy,
                findOne: (jest.fn as unknown as any)().mockResolvedValue(order),
              };
            return {};
          },
        ),
      } as any;
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment('order-1', {
        paymentMethodId: 'method-1',
        amount: '400.0000',
        paymentDate: '2026-01-01',
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.PARTIAL,
          paidAmount: '400.0000',
          balanceDue: '600.0000',
        }),
      );
    });

    it('posts a SALES_PAYMENT JE inside the payment transaction', async () => {
      const order = mockOrder({ status: SalesOrderStatus.DRAFT });
      methodRepo.findOne.mockResolvedValue(
        mockMethod({ accountingChannel: 'CASH' }),
      );
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(order);
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) => {
            if (entity === SalesOrderPayment) {
              return {
                create: (jest.fn as unknown as any)().mockImplementation(
                  (d) => d,
                ),
                save: (jest.fn as unknown as any)().mockImplementation((d) =>
                  Promise.resolve({ id: 'payment-new', ...d }),
                ),
                find: (jest.fn as unknown as any)().mockResolvedValue([
                  { amount: '500.0000' },
                ]),
              };
            }
            return { findOne, update };
          },
        ),
      } as unknown as EntityManager;
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment(
        'order-1',
        {
          paymentMethodId: 'method-1',
          amount: '500.0000',
          paymentDate: '2026-07-10',
        } as any,
        'u',
        'admin',
      );

      expect(accountingPort.postSalesPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          salesOrderId: 'order-1',
          channel: 'CASH',
          amount: '500.00',
          paymentRowId: 'payment-new',
        }),
        expect.anything(),
      );
    });

    it('accepts a payment exactly equal to the remaining balance', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '40.0000' }, { amount: '60.0000' }] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '40.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment(order.id, {
        amount: '60.0000',
        paymentMethodId: 'method-1',
        paymentDate: '2026-09-17',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.PAID,
        }),
      );
    });

    it('rejects a payment one minor unit over the remaining balance', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '40.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayment(order.id, {
          amount: '60.0001',
          paymentMethodId: 'method-1',
          paymentDate: '2026-09-17',
        }),
        // Pin both figures, not just the phrase: the reported "remaining
        // balance" is what the user acts on, and it is computed separately
        // from the comparison that rejects. 100.0000 total - 40.0000 persisted.
      ).rejects.toThrow(
        'Payment amount (60.0001) exceeds remaining balance (60.0000)',
      );

      // The rejection must leave no trace: no journal posting, no status write.
      expect(accountingPort.postSalesPayment).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('names the state when the order is already fully paid', async () => {
      // Remaining is exactly zero: a negative "remaining balance" figure would
      // not be actionable, so the message names the state instead.
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '100.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayment(order.id, {
          amount: '0.0001',
          paymentMethodId: 'method-1',
          paymentDate: '2026-09-17',
        }),
      ).rejects.toThrow(
        'This order is already fully paid. No additional payment can be recorded.',
      );

      expect(accountingPort.postSalesPayment).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('reports the overage when the order is already overpaid', async () => {
      // Reachable via the RETAINED route: a total reduced to 100.00 after
      // 170.00 was paid. The overage is reported as a positive figure; the
      // internal remaining balance keeps its sign.
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '170.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayment(order.id, {
          amount: '10.0000',
          paymentMethodId: 'method-1',
          paymentDate: '2026-09-17',
        }),
      ).rejects.toThrow(
        'This order is already overpaid by 70.0000. No additional payment can be recorded.',
      );

      expect(accountingPort.postSalesPayment).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('accepts a payment one minor unit under the remaining balance', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '40.0000' }, { amount: '59.9999' }] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '40.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment(order.id, {
        amount: '59.9999',
        paymentMethodId: 'method-1',
        paymentDate: '2026-09-17',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.PARTIAL,
        }),
      );
    });

    it('accepts a new payment up to the NET remaining after a refund', async () => {
      // Persisted: paid 100, refunded 40 (negative row) => net 60 against a 100 total.
      // Remaining is 40 by net, but 0 by gross. Accepting 40 proves the guard reads net.
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [
          { amount: '100.0000' },
          { amount: '-40.0000' },
          { amount: '40.0000' },
        ] as SalesOrderPayment[],
        update,
        order,
        [{ amount: '100.0000' }, { amount: '-40.0000' }] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordPayment(order.id, {
        amount: '40.0000',
        paymentMethodId: 'method-1',
        paymentDate: '2026-09-17',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.PAID,
        }),
      );
    });
  });

  describe('recordRefund', () => {
    it('throws BadRequestException for non-positive amount', async () => {
      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-1',
          amount: '0.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when order not found', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [],
        (jest.fn as unknown as any)(),
        null as any,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );
      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException when order is CANCELLED', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [],
        (jest.fn as unknown as any)(),
        mockOrder({ status: SalesOrderStatus.CANCELLED }),
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );
      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException when refund amount exceeds net paid', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [{ amount: '400.0000' }] as SalesOrderPayment[],
        (jest.fn as unknown as any)(),
        mockOrder({ paymentStatus: SalesOrderPaymentStatus.PARTIAL }),
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-1',
          amount: '500.0000',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    // #1107 made the FRONTEND preset per-method net capacity. That must never
    // become a server-side per-method ceiling: cross-method refunds (#1096) are
    // limited by aggregate net paid alone. This test fails the moment a
    // per-method cap is reintroduced here.
    it("accepts a refund exceeding one method's paid amount but within net paid (#1096, #1107)", async () => {
      const order = mockOrder({ paymentStatus: SalesOrderPaymentStatus.PAID });
      orderRepo.findOne.mockResolvedValue(order);
      // The method id must match the refund DTO's, or a per-method cap would
      // compare against an empty set and pass vacuously.
      methodRepo.findOne.mockResolvedValue(mockMethod({ id: 'method-cash' }));

      // Paid Cash 100 + Bank 200 => net paid 300. Refund 250 entirely through
      // Cash: 2.5x what Cash itself received, but well inside the aggregate.
      const mockManager = buildMockManager([
        { paymentMethodId: 'method-cash', amount: '100.0000' },
        { paymentMethodId: 'method-bank', amount: '200.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-cash',
          amount: '250.0000',
          paymentDate: '2026-01-01',
        }),
      ).resolves.toBeDefined();
    });

    it('still rejects a refund above aggregate net paid after a prior refund (#1107)', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod({ id: 'method-bank' }));
      // Paid Cash 100 + Bank 200, already refunded Cash 50 => net paid 250.
      const manager = buildMockManager(
        [
          { paymentMethodId: 'method-cash', amount: '100.0000' },
          { paymentMethodId: 'method-bank', amount: '200.0000' },
          { paymentMethodId: 'method-cash', amount: '-50.0000' },
        ] as SalesOrderPayment[],
        (jest.fn as unknown as any)(),
        mockOrder({ paymentStatus: SalesOrderPaymentStatus.PARTIAL }),
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-bank',
          amount: '250.0100',
          paymentDate: '2026-01-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    // recordRefunds is the path the refund DIALOG actually submits to (it sends
    // an array), and it carries its own copy of the aggregate check. The
    // singular-path test above cannot lock this one.
    it('accepts multi-line cross-method refunds within aggregate net paid (#1096, #1107)', async () => {
      const order = mockOrder({ paymentStatus: SalesOrderPaymentStatus.PAID });
      orderRepo.findOne.mockResolvedValue(order);
      // recordRefunds resolves each distinct method id, so answer by id rather
      // than returning one fixed method for every lookup.
      methodRepo.findOne.mockImplementation(({ where }: any) =>
        Promise.resolve(mockMethod({ id: where.id })),
      );

      // Paid Cash 100 + Bank 200 => net paid 300. Refund Cash 250 + Bank 50:
      // Cash's line alone is 2.5x what Cash received, and the total is 300.
      const mockManager = buildMockManager([
        { paymentMethodId: 'method-cash', amount: '100.0000' },
        { paymentMethodId: 'method-bank', amount: '200.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      const results = await service.recordRefunds('order-1', [
        {
          paymentMethodId: 'method-cash',
          amount: '250.0000',
          paymentDate: '2026-01-01',
        },
        {
          paymentMethodId: 'method-bank',
          amount: '50.0000',
          paymentDate: '2026-01-01',
        },
      ] as any);

      expect(results).toHaveLength(2);
      // Refunds are stored as negative rows on the selected method.
      expect(results[0]).toMatchObject({
        paymentMethodId: 'method-cash',
        amount: '-250.0000',
      });
      expect(results[1]).toMatchObject({
        paymentMethodId: 'method-bank',
        amount: '-50.0000',
      });
    });

    it('rejects multi-line refunds whose TOTAL exceeds net paid (#1107)', async () => {
      const order = mockOrder({ paymentStatus: SalesOrderPaymentStatus.PAID });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockImplementation(({ where }: any) =>
        Promise.resolve(mockMethod({ id: where.id })),
      );

      // Net paid 300; the lines total 300.01. Each line on its own would pass a
      // naive per-line check, so this pins the check to the SUM.
      const mockManager = buildMockManager([
        { paymentMethodId: 'method-cash', amount: '100.0000' },
        { paymentMethodId: 'method-bank', amount: '200.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await expect(
        service.recordRefunds('order-1', [
          {
            paymentMethodId: 'method-cash',
            amount: '150.0000',
            paymentDate: '2026-01-01',
          },
          {
            paymentMethodId: 'method-bank',
            amount: '150.0100',
            paymentDate: '2026-01-01',
          },
        ] as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates negative payment record inside a transaction', async () => {
      const order = mockOrder({ paymentStatus: SalesOrderPaymentStatus.PAID });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      paymentRepo.find.mockResolvedValue([
        { amount: '1000.0000' },
      ] as SalesOrderPayment[]);

      const mockManager = buildMockManager([
        { amount: '1000.0000' },
        { amount: '-400.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await service.recordRefund('order-1', {
        paymentMethodId: 'method-1',
        amount: '400.0000',
        paymentDate: '2026-01-01',
      });

      expect(dataSource.transaction).toHaveBeenCalled();
      expect(auditLogService.log).toHaveBeenCalledWith(
        'CREATE',
        'SalesOrderPayment',
        expect.any(String),
        expect.objectContaining({
          newValues: expect.objectContaining({ amount: -400 }),
        }),
      );
    });

    it('records the resulting payment status in the refund audit log', async () => {
      const order = mockOrder({
        paymentStatus: SalesOrderPaymentStatus.OVERPAID,
        totalAmount: '1000.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      paymentRepo.find.mockResolvedValue([
        { amount: '1200.0000' },
      ] as SalesOrderPayment[]);

      // After refunding 200, the manager-side find returns net 1000 -> status PAID
      const mockManager = buildMockManager([
        { amount: '1200.0000' },
        { amount: '-200.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await service.recordRefund('order-1', {
        paymentMethodId: 'method-1',
        amount: '200.0000',
        paymentDate: '2026-01-01',
      });

      expect(auditLogService.log).toHaveBeenCalledWith(
        'CREATE',
        'SalesOrderPayment',
        expect.any(String),
        expect.objectContaining({
          newValues: expect.objectContaining({
            amount: -200,
            resultingPaymentStatus: SalesOrderPaymentStatus.PAID,
          }),
        }),
      );
    });

    it('allows refund on FULFILLED orders', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.FULFILLED,
        paymentStatus: SalesOrderPaymentStatus.PAID,
      });
      methodRepo.findOne.mockResolvedValue(mockMethod());

      const mockManager = buildMockManager(
        [{ amount: '1000.0000' }] as SalesOrderPayment[],
        (jest.fn as unknown as any)(),
        order,
      );
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(mockManager),
      );

      await expect(
        service.recordRefund('order-1', {
          paymentMethodId: 'method-1',
          amount: '1000.0000',
          paymentDate: '2026-01-01',
        }),
      ).resolves.not.toThrow();
    });

    it('lock-reads the order and computes the refund cap inside the transaction', async () => {
      const order = mockOrder({ status: SalesOrderStatus.READY });
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(order);
      const paymentFind = (jest.fn as unknown as any)().mockResolvedValue([
        { amount: '1000.0000' },
      ]);
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) => {
            if (entity === SalesOrderPayment) {
              return {
                create: (jest.fn as unknown as any)().mockImplementation(
                  (d) => d,
                ),
                save: (jest.fn as unknown as any)().mockImplementation((d) =>
                  Promise.resolve({ id: 'r1', ...d }),
                ),
                find: paymentFind,
              };
            }
            return { findOne, update: (jest.fn as unknown as any)() };
          },
        ),
      } as unknown as EntityManager;
      methodRepo.findOne.mockResolvedValue(mockMethod());
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordRefund('order-1', {
        amount: '400.0000',
        paymentMethodId: 'method-1',
        paymentDate: new Date(),
      } as any);

      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'order-1' },
          lock: { mode: 'pessimistic_write' },
        }),
      );
      expect(paymentFind).toHaveBeenCalled();
    });

    it('throws ConflictException in-lock when the order is CANCELLED', async () => {
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(
        mockOrder({ status: SalesOrderStatus.CANCELLED }),
      );
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) =>
            entity === SalesOrderPayment
              ? {
                  find: (jest.fn as unknown as any)(),
                  create: (jest.fn as unknown as any)(),
                  save: (jest.fn as unknown as any)(),
                }
              : { findOne, update: (jest.fn as unknown as any)() },
        ),
      } as unknown as EntityManager;
      methodRepo.findOne.mockResolvedValue(mockMethod());
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordRefund('order-1', {
          amount: '100.0000',
          paymentMethodId: 'method-1',
          paymentDate: new Date(),
        } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('posts a SALES_REFUND JE inside the refund transaction', async () => {
      const order = mockOrder({ status: SalesOrderStatus.READY });
      methodRepo.findOne.mockResolvedValue(
        mockMethod({ accountingChannel: 'BANK' }),
      );
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(order);
      const paymentFind = (jest.fn as unknown as any)().mockResolvedValue([
        { amount: '1000.0000' },
      ]);
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) => {
            if (entity === SalesOrderPayment) {
              return {
                create: (jest.fn as unknown as any)().mockImplementation(
                  (d) => d,
                ),
                save: (jest.fn as unknown as any)().mockImplementation((d) =>
                  Promise.resolve({ id: 'refund-new', ...d }),
                ),
                find: paymentFind,
              };
            }
            return { findOne, update: (jest.fn as unknown as any)() };
          },
        ),
      } as unknown as EntityManager;
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.recordRefund(
        'order-1',
        {
          paymentMethodId: 'method-1',
          amount: '400.0000',
          paymentDate: '2026-07-10',
        } as any,
        'u',
        'admin',
      );

      expect(accountingPort.postSalesRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          salesOrderId: 'order-1',
          channel: 'BANK',
          amount: '400.00',
          refundRowId: 'refund-new',
        }),
        expect.anything(),
      );
    });

    it('rejects a refund exceeding net paid (cap read in-lock)', async () => {
      const findOne = (jest.fn as unknown as any)().mockResolvedValue(
        mockOrder({ status: SalesOrderStatus.READY }),
      );
      const manager = {
        getRepository: (jest.fn as unknown as any)().mockImplementation(
          (entity) =>
            entity === SalesOrderPayment
              ? {
                  find: (jest.fn as unknown as any)().mockResolvedValue([
                    { amount: '100.0000' },
                  ]),
                  create: (jest.fn as unknown as any)(),
                  save: (jest.fn as unknown as any)(),
                }
              : { findOne, update: (jest.fn as unknown as any)() },
        ),
      } as unknown as EntityManager;
      methodRepo.findOne.mockResolvedValue(mockMethod());
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordRefund('order-1', {
          amount: '500.0000',
          paymentMethodId: 'method-1',
          paymentDate: new Date(),
        } as any),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('READY status reconciliation', () => {
    it('flips DRAFT -> READY when a payment pays the order in full', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '100.0000' }] as SalesOrderPayment[],
        update,
        order,
        [] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(manager),
      );

      await service.recordPayment(order.id, {
        amount: '100.0000',
        paymentMethodId: 'method-1',
        paymentDate: '2026-05-30',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          status: SalesOrderStatus.READY,
          paymentStatus: SalesOrderPaymentStatus.PAID,
        }),
      );
    });

    it('still derives OVERPAID when an order total is reduced below net paid', async () => {
      // The guard covers NEW payments only. Reducing the total after payment is
      // the retained route to OVERPAID (#1245) and must remain reachable.
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '120.0000' }] as SalesOrderPayment[],
        update,
        order,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.reconcileOrderState(order.id);

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.OVERPAID,
        }),
      );
      expect(order.status).toBe(SalesOrderStatus.DRAFT);
    });

    it('still persists a negative balanceDue when an order total is reduced below net paid', async () => {
      // Companion to the OVERPAID flip above: the retained reconciliation route
      // must keep writing the overpaid balance exactly as it did on the old
      // recordPayment path.
      const order = mockOrder({ totalAmount: '1000.0000' });
      const updateSpy = (jest.fn as unknown as any)().mockResolvedValue(
        undefined,
      );
      const manager = buildMockManager(
        [{ amount: '1200.0000' }] as SalesOrderPayment[],
        updateSpy,
        order,
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await service.reconcileOrderState(order.id);

      expect(updateSpy).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.OVERPAID,
          paidAmount: '1200.0000',
          balanceDue: '-200.0000',
        }),
      );
    });

    it('flips READY -> DRAFT when a refund drops below full payment', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.READY,
        paymentStatus: SalesOrderPaymentStatus.PAID,
        totalAmount: '100.0000',
      });
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '100.0000' }, { amount: '-40.0000' }] as SalesOrderPayment[],
        update,
        order,
      );
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(manager),
      );

      await service.recordRefund(order.id, {
        amount: '40.0000',
        paymentMethodId: 'method-1',
        paymentDate: '2026-05-30',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          status: SalesOrderStatus.DRAFT,
          paymentStatus: SalesOrderPaymentStatus.PARTIAL,
        }),
      );
    });

    it('leaves status DRAFT when a partial payment does not reach full', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [{ amount: '30.0000' }] as SalesOrderPayment[],
        update,
        order,
      );
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(manager),
      );

      await service.recordPayment(order.id, {
        amount: '30.0000',
        paymentMethodId: 'method-1',
        paymentDate: '2026-05-30',
      });

      expect(update).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          paymentStatus: SalesOrderPaymentStatus.PARTIAL,
        }),
      );
      expect(update.mock.calls[0][1]).not.toHaveProperty('status');
    });
  });

  describe('payment guards under READY', () => {
    it('rejects a new payment on a READY order', async () => {
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const manager = buildMockManager(
        [],
        (jest.fn as unknown as any)(),
        mockOrder({ status: SalesOrderStatus.READY }),
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayment('order-1', {
          amount: '10.0000',
          paymentMethodId: 'method-1',
          paymentDate: '2026-05-30',
        }),
      ).rejects.toThrow('Payments can only be recorded on DRAFT orders');
    });

    it('allows a refund on a READY order', async () => {
      orderRepo.findOne.mockResolvedValue(
        mockOrder({
          status: SalesOrderStatus.READY,
          paymentStatus: SalesOrderPaymentStatus.PAID,
          totalAmount: '100.0000',
        }),
      );
      methodRepo.findOne.mockResolvedValue(mockMethod());
      paymentRepo.find.mockResolvedValue([
        { amount: '100.0000' },
      ] as SalesOrderPayment[]);
      const manager = buildMockManager([
        { amount: '100.0000' },
        { amount: '-40.0000' },
      ] as SalesOrderPayment[]);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(manager),
      );

      await expect(
        service.recordRefund('order-1', {
          amount: '40.0000',
          paymentMethodId: 'method-1',
          paymentDate: '2026-05-30',
        }),
      ).resolves.toBeDefined();
    });
  });

  describe('recordPayments', () => {
    it('returns empty array when dtos is empty', async () => {
      const result = await service.recordPayments('order-1', []);
      expect(result).toEqual([]);
    });

    it('inserts all payment rows in a single transaction and returns results', async () => {
      dataSource.transaction.mockClear();
      orderRepo.findOne.mockResolvedValue(mockOrder());
      methodRepo.findOne.mockResolvedValue(mockMethod());

      const paymentRecordsAfterSave = [
        { id: 'payment-new-1', amount: '100.0000', salesOrderId: 'order-1' },
        { id: 'payment-new-2', amount: '200.0000', salesOrderId: 'order-1' },
      ] as SalesOrderPayment[];

      const manager = buildMockManager(paymentRecordsAfterSave);
      (dataSource.transaction as any).mockImplementation(
        async (cb: (m: EntityManager) => Promise<any>) => cb(manager),
      );

      const dtos = [
        {
          paymentMethodId: 'method-1',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        },
        {
          paymentMethodId: 'method-1',
          amount: '200.0000',
          paymentDate: '2026-01-02',
        },
      ];

      const results = await service.recordPayments('order-1', dtos);
      expect(results).toHaveLength(2);
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it('throws if any dto has invalid paymentMethodId', async () => {
      orderRepo.findOne.mockResolvedValue(mockOrder());
      methodRepo.findOne.mockResolvedValue(null);

      const dtos = [
        {
          paymentMethodId: 'bad-method',
          amount: '100.0000',
          paymentDate: '2026-01-01',
        },
      ];
      await expect(service.recordPayments('order-1', dtos)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a batch whose lines individually fit but jointly exceed the total', async () => {
      const order = mockOrder({
        status: SalesOrderStatus.DRAFT,
        totalAmount: '100.0000',
      });
      orderRepo.findOne.mockResolvedValue(order);
      methodRepo.findOne.mockResolvedValue(mockMethod());
      const update = (jest.fn as unknown as any)().mockResolvedValue(undefined);
      const manager = buildMockManager(
        [] as SalesOrderPayment[],
        update,
        order,
        [] as SalesOrderPayment[],
      );
      (dataSource.transaction as any).mockImplementation(async (cb: any) =>
        cb(manager),
      );

      await expect(
        service.recordPayments(order.id, [
          {
            amount: '60.0000',
            paymentMethodId: 'method-1',
            paymentDate: '2026-09-17',
          },
          {
            amount: '60.0000',
            paymentMethodId: 'method-1',
            paymentDate: '2026-09-17',
          },
        ] as any),
      ).rejects.toThrow(/exceeds remaining balance/i);

      expect(accountingPort.postSalesPayment).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  });

  describe('listPayments', () => {
    it('throws NotFoundException when order not found', async () => {
      orderRepo.findOne.mockResolvedValue(null);
      await expect(service.listPayments('order-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns payments ordered by paymentDate', async () => {
      orderRepo.findOne.mockResolvedValue(mockOrder());
      paymentRepo.find.mockResolvedValue([
        { id: 'p1', amount: '500.0000' },
      ] as SalesOrderPayment[]);

      const result = await service.listPayments('order-1');

      expect(paymentRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { salesOrderId: 'order-1' },
          order: { paymentDate: 'ASC' },
        }),
      );
      expect(result).toHaveLength(1);
    });
  });
});
