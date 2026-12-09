import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { BadRequestException } from '@nestjs/common';
import { ExpensePaymentService } from './expense-payment.service';
import {
  Expense,
  ExpenseDocumentStatus,
  ExpensePaymentStatus,
} from '../entities/expense.entity';
import { ExpensePayment } from '../entities/expense-payment.entity';
import { PaymentMethodEntity } from '../../../database/entities/payment-method.entity';
import { ExpenseService } from './expense.service';
import { AccountingPostingService } from './accounting-posting.service';
import { AuditLogService } from '../../audit-logs/services';
import { toMinorUnits, formatScale4 } from '@/common/utils/money';

describe('ExpensePaymentService', () => {
  let service: ExpensePaymentService;
  let dataSource: any;
  let expenseService: any;
  let posting: any;
  let auditLogService: any;

  beforeEach(async () => {
    dataSource = { transaction: (jest.fn as unknown as any)() } as any;
    expenseService = { findOne: (jest.fn as unknown as any)() } as any;
    posting = {
      postExpensePayment: (jest.fn as unknown as any)().mockResolvedValue({
        journalEntryId: 'je-1',
      }),
      postExpenseRefund: (jest.fn as unknown as any)().mockResolvedValue({
        journalEntryId: 'je-2',
      }),
    } as any;
    auditLogService = { log: (jest.fn as unknown as any)() } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpensePaymentService,
        { provide: DataSource, useValue: dataSource },
        { provide: ExpenseService, useValue: expenseService },
        { provide: AccountingPostingService, useValue: posting },
        { provide: AuditLogService, useValue: auditLogService },
      ],
    }).compile();

    service = module.get(ExpensePaymentService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  function lockedExpense(overrides: Partial<any> = {}) {
    return {
      id: 'exp-1',
      expenseNumber: 'EXP-26-001',
      totalAmount: '1500.0000',
      paidAmount: '0.0000',
      balance: '1500.0000',
      expenseAccountId: 'acc-1',
      documentStatus: ExpenseDocumentStatus.DRAFT,
      ...overrides,
    };
  }

  function cashMethod() {
    return {
      id: 'pm-1',
      code: 'CASH',
      name: 'Cash',
      isActive: true,
      useForPurchases: true,
      accountingChannel: 'CASH',
    };
  }

  function bankMethod() {
    return {
      id: 'pm-2',
      code: 'BANK',
      name: 'Bank Transfer',
      isActive: true,
      useForPurchases: true,
      accountingChannel: 'BANK',
    };
  }

  let savedPayments: any[];
  let txExpenseRepo: any;
  let txPmRepo: any;
  let txPayRepo: any;
  let txManager: any;

  function setupTx(
    overrides: {
      expenseOverrides?: Partial<any>;
      paymentMethods?: Record<string, any>;
      allPayments?: any[];
    } = {},
  ) {
    const exp = lockedExpense(overrides.expenseOverrides);
    savedPayments = [];

    txExpenseRepo = {
      findOne: (jest.fn as unknown as any)().mockResolvedValue(exp),
      update: (jest.fn as unknown as any)().mockResolvedValue({}),
    };

    const pmMap = overrides.paymentMethods ?? {
      'pm-1': cashMethod(),
      'pm-2': bankMethod(),
    };
    txPmRepo = {
      findOne: (jest.fn as unknown as any)().mockImplementation((opts: any) => {
        const id = opts.where.id;
        const method = pmMap[id];
        if (!method) return Promise.resolve(null);
        if (
          opts.where.isActive !== undefined &&
          method.isActive !== opts.where.isActive
        )
          return Promise.resolve(null);
        if (
          opts.where.useForPurchases !== undefined &&
          method.useForPurchases !== opts.where.useForPurchases
        )
          return Promise.resolve(null);
        return Promise.resolve(method);
      }),
    };

    txPayRepo = {
      create: (jest.fn as unknown as any)((x: any) => ({ ...x })),
      save: (jest.fn as unknown as any)(async (x: any) => {
        const row = { ...x, id: `pay-${savedPayments.length + 1}` };
        savedPayments.push(row);
        return row;
      }),
      find: (jest.fn as unknown as any)(async (opts: any) => {
        if (opts?.where?.id) {
          return savedPayments.filter((p) => p.id === opts.where.id);
        }
        return overrides.allPayments ?? savedPayments;
      }),
    };

    txManager = {
      getRepository: (jest.fn as unknown as any)().mockImplementation(
        (entity: any) => {
          if (entity === Expense) return txExpenseRepo;
          if (entity === PaymentMethodEntity) return txPmRepo;
          if (entity === ExpensePayment) return txPayRepo;
          return {};
        },
      ),
    };

    (dataSource.transaction as any).mockImplementation(async (cb: any) =>
      cb(txManager),
    );

    return { manager: txManager, expense: exp };
  }

  describe('pay', () => {
    const validDto = {
      payments: [
        {
          paymentMethodId: 'pm-1',
          amount: '1000.0000',
          paymentDate: '2026-07-20',
          reference: 'REF-001',
        },
        {
          paymentMethodId: 'pm-2',
          amount: '500.0000',
          paymentDate: '2026-07-21',
        },
      ],
    };

    it('rejects empty payments array', async () => {
      await expect(
        service.pay('exp-1', { payments: [] }, 'user-1', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects null/undefined payments', async () => {
      await expect(
        service.pay('exp-1', {} as any, 'user-1', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects any row amount <= 0', async () => {
      await expect(
        service.pay(
          'exp-1',
          {
            payments: [
              {
                paymentMethodId: 'pm-1',
                amount: '0.0000',
                paymentDate: '2026-07-20',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow('Payment amount must be greater than zero');

      await expect(
        service.pay(
          'exp-1',
          {
            payments: [
              {
                paymentMethodId: 'pm-1',
                amount: '-100.0000',
                paymentDate: '2026-07-20',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow('Payment amount must be greater than zero');
    });

    it('rejects CANCELLED expense inside the lock', async () => {
      setupTx({
        expenseOverrides: { documentStatus: ExpenseDocumentStatus.CANCELLED },
      });
      await expect(
        service.pay('exp-1', validDto, 'user-1', 'admin'),
      ).rejects.toThrow('Cancelled expenses cannot receive payments');
    });

    it('rejects inactive payment method', async () => {
      setupTx({
        paymentMethods: { 'pm-1': { ...cashMethod(), isActive: false } },
      });
      await expect(
        service.pay(
          'exp-1',
          {
            payments: [
              {
                paymentMethodId: 'pm-1',
                amount: '500.0000',
                paymentDate: '2026-07-20',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow(
        'Payment method pm-1 not found, inactive, or not enabled for purchases',
      );
    });

    it('rejects non-purchase payment method', async () => {
      setupTx({
        paymentMethods: { 'pm-1': { ...cashMethod(), useForPurchases: false } },
      });
      await expect(
        service.pay(
          'exp-1',
          {
            payments: [
              {
                paymentMethodId: 'pm-1',
                amount: '500.0000',
                paymentDate: '2026-07-20',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow(
        'Payment method pm-1 not found, inactive, or not enabled for purchases',
      );
    });

    it('accepts an overpayment, recording a negative balance and OVERPAID status', async () => {
      // Arrange the same expense the previous rejection test used (total 1500.0000),
      // then pay more than the outstanding balance.
      setupTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.pay(
        'exp-1',
        {
          payments: [
            {
              paymentMethodId: 'pm-1',
              amount: '1600.0000',
              paymentDate: '2026-08-05',
            },
          ],
        },
        'user-1',
        'admin',
      );

      const agg = ExpenseService.computeAggregates('1500.0000', [
        { amount: '1600.0000' },
      ]);
      expect(agg.paidAmount).toBe('1600.0000');
      expect(agg.balance).toBe('-100.0000');
      expect(agg.paymentStatus).toBe(ExpensePaymentStatus.OVERPAID);
      expect(txExpenseRepo.update).toHaveBeenCalledWith('exp-1', {
        paidAmount: '1600.0000',
        balance: '-100.0000',
        paymentStatus: ExpensePaymentStatus.OVERPAID,
        documentStatus: ExpenseDocumentStatus.COMPLETED,
      });
    });

    it('happy path: persists payments, posts JE once per row, recomputes aggregates', async () => {
      const exp = lockedExpense({ balance: '1500.0000' });
      setupTx({ expenseOverrides: exp });
      expenseService.findOne.mockResolvedValue({
        id: 'exp-1',
        expenseNumber: 'EXP-26-001',
        payments: [],
      } as any);

      const result = await service.pay('exp-1', validDto, 'user-1', 'admin');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);

      expect(txExpenseRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          lock: { mode: 'pessimistic_write' },
        }),
      );

      expect(txPayRepo.save).toHaveBeenCalledTimes(2);
      expect(txPayRepo.save).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          expenseId: 'exp-1',
          paymentMethodId: 'pm-1',
          amount: '1000.0000',
          paymentDate: '2026-07-20',
          reference: 'REF-001',
          sourcePaymentId: null,
        }),
      );
      expect(txPayRepo.save).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          expenseId: 'exp-1',
          paymentMethodId: 'pm-2',
          amount: '500.0000',
          paymentDate: '2026-07-21',
          reference: null,
          sourcePaymentId: null,
        }),
      );

      expect(posting.postExpensePayment).toHaveBeenCalledTimes(2);
      expect(posting.postExpensePayment).toHaveBeenNthCalledWith(
        1,
        {
          expenseId: 'exp-1',
          paymentRowId: 'pay-1',
          expenseAccountId: 'acc-1',
          channel: 'CASH',
          paymentMethodId: 'pm-1',
          amount: '1000.00',
          sourceRef: 'EXP-26-001',
          entryDate: '2026-07-20',
          createdBy: 'admin',
        },
        txManager,
      );
      expect(posting.postExpensePayment).toHaveBeenNthCalledWith(
        2,
        {
          expenseId: 'exp-1',
          paymentRowId: 'pay-2',
          expenseAccountId: 'acc-1',
          channel: 'BANK',
          paymentMethodId: 'pm-2',
          amount: '500.00',
          sourceRef: 'EXP-26-001',
          entryDate: '2026-07-21',
          createdBy: 'admin',
        },
        txManager,
      );

      expect(txPayRepo.find).toHaveBeenCalledWith({
        where: { expenseId: 'exp-1' } as any,
      });
      expect(txExpenseRepo.update).toHaveBeenCalledWith('exp-1', {
        paidAmount: '1500.0000',
        balance: '0.0000',
        paymentStatus: ExpensePaymentStatus.PAID,
        documentStatus: ExpenseDocumentStatus.COMPLETED,
      });

      expect(auditLogService.log).toHaveBeenCalledWith(
        'PAYMENT',
        'Expense',
        expect.stringContaining('EXP-26-001'),
        expect.objectContaining({
          entityId: 'exp-1',
          userId: 'user-1',
          username: 'admin',
        }),
      );

      expect(expenseService.findOne).toHaveBeenCalledWith('exp-1');
      expect(result).toBeDefined();
    });

    it('handles partial payment correctly', async () => {
      const exp = lockedExpense({ balance: '1500.0000' });
      setupTx({ expenseOverrides: exp });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.pay(
        'exp-1',
        {
          payments: [
            {
              paymentMethodId: 'pm-1',
              amount: '600.0000',
              paymentDate: '2026-07-20',
            },
          ],
        },
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith('exp-1', {
        paidAmount: '600.0000',
        balance: '900.0000',
        paymentStatus: ExpensePaymentStatus.PARTIAL,
        documentStatus: ExpenseDocumentStatus.DRAFT,
      });
    });

    it('caches payment method across multiple rows using same method', async () => {
      setupTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.pay(
        'exp-1',
        {
          payments: [
            {
              paymentMethodId: 'pm-1',
              amount: '500.0000',
              paymentDate: '2026-07-20',
            },
            {
              paymentMethodId: 'pm-1',
              amount: '500.0000',
              paymentDate: '2026-07-21',
            },
            {
              paymentMethodId: 'pm-2',
              amount: '500.0000',
              paymentDate: '2026-07-22',
            },
          ],
        },
        'user-1',
        'admin',
      );

      expect(txPmRepo.findOne).toHaveBeenCalledTimes(2);
    });

    it('uses system as default userId when not provided', async () => {
      setupTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.pay('exp-1', {
        payments: [
          {
            paymentMethodId: 'pm-1',
            amount: '500.0000',
            paymentDate: '2026-07-20',
          },
        ],
      });

      expect(auditLogService.log).toHaveBeenCalledWith(
        'PAYMENT',
        'Expense',
        expect.any(String),
        expect.objectContaining({ userId: 'system', username: undefined }),
      );
    });

    it('sets COMPLETED when a payment settles the expense exactly', async () => {
      setupTx({ expenseOverrides: { totalAmount: '1000.0000' } });

      await service.pay('exp-1', {
        payments: [
          {
            paymentMethodId: 'pm-1',
            amount: '1000',
            paymentDate: '2026-08-06',
          },
        ],
      } as any);

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paymentStatus: ExpensePaymentStatus.PAID,
          documentStatus: ExpenseDocumentStatus.COMPLETED,
        }),
      );
    });

    it('sets COMPLETED + OVERPAID when a single batch exceeds the total', async () => {
      setupTx({ expenseOverrides: { totalAmount: '1000.0000' } });

      await service.pay('exp-1', {
        payments: [
          {
            paymentMethodId: 'pm-1',
            amount: '1200',
            paymentDate: '2026-08-06',
          },
        ],
      } as any);

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paymentStatus: ExpensePaymentStatus.OVERPAID,
          documentStatus: ExpenseDocumentStatus.COMPLETED,
        }),
      );
    });

    it('stays DRAFT when the payment leaves a balance', async () => {
      setupTx({ expenseOverrides: { totalAmount: '1000.0000' } });

      await service.pay('exp-1', {
        payments: [
          { paymentMethodId: 'pm-1', amount: '300', paymentDate: '2026-08-06' },
        ],
      } as any);

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paymentStatus: ExpensePaymentStatus.PARTIAL,
          documentStatus: ExpenseDocumentStatus.DRAFT,
        }),
      );
    });

    it('rejects a further payment on an already-settled expense', async () => {
      setupTx({
        expenseOverrides: {
          totalAmount: '1000.0000',
          documentStatus: ExpenseDocumentStatus.COMPLETED,
          paymentStatus: ExpensePaymentStatus.PAID,
        },
      });

      await expect(
        service.pay('exp-1', {
          payments: [
            {
              paymentMethodId: 'pm-1',
              amount: '50',
              paymentDate: '2026-08-06',
            },
          ],
        } as any),
      ).rejects.toThrow('Settled expenses cannot receive further payments');

      expect(txExpenseRepo.update).not.toHaveBeenCalled();
    });
  });

  describe('refund', () => {
    const cashPayment = {
      id: 'p1',
      expenseId: 'exp-1',
      amount: '1000.0000',
      paymentDate: '2026-07-20',
      sourcePaymentId: null,
      paymentMethodId: 'pm-1',
    };

    const validDto = {
      refunds: [
        {
          paymentMethodId: 'pm-1',
          amount: '300.0000',
          refundDate: '2026-07-25',
          reference: 'REF-R1',
        },
      ],
    };

    /** rows: every ExpensePayment on the document, refunds already negative. */
    function setupRefundTx(
      overrides: { expenseOverrides?: Partial<any>; rows?: any[] } = {},
    ) {
      const rows = overrides.rows ?? [cashPayment];
      setupTx({
        expenseOverrides: overrides.expenseOverrides,
        paymentMethods: { 'pm-1': cashMethod(), 'pm-2': bankMethod() },
      });
      txPayRepo.find = (jest.fn as unknown as any)().mockImplementation(
        async () => [...rows, ...savedPayments],
      );
    }

    it('rejects empty refunds array', async () => {
      await expect(
        service.refund('exp-1', { refunds: [] }, 'user-1', 'admin'),
      ).rejects.toThrow('At least one refund row is required');
    });

    it('rejects null/undefined refunds', async () => {
      await expect(
        service.refund('exp-1', {} as any, 'user-1', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects any row amount <= 0', async () => {
      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-1',
                amount: '0.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow('Refund amount must be greater than zero');

      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-1',
                amount: '-50.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow('Refund amount must be greater than zero');
    });

    it('rejects CANCELLED expense before source validation, inside lock', async () => {
      setupRefundTx({
        expenseOverrides: { documentStatus: ExpenseDocumentStatus.CANCELLED },
      });
      await expect(
        service.refund('exp-1', validDto, 'user-1', 'admin'),
      ).rejects.toThrow('Cancelled expenses cannot be refunded');
    });

    it('allows refunding more through one method than that method ever paid', async () => {
      // Paid 100 Cash + 900 Bank; refund 200 entirely through Cash.
      setupRefundTx({
        rows: [
          { ...cashPayment, amount: '100.0000' },
          {
            id: 'p2',
            expenseId: 'exp-1',
            amount: '900.0000',
            paymentDate: '2026-07-20',
            sourcePaymentId: null,
            paymentMethodId: 'pm-2',
          },
        ],
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '200.0000',
              refundDate: '2026-07-25',
            },
          ],
        },
        'user-1',
        'admin',
      );

      expect(txPayRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentMethodId: 'pm-1',
          amount: '-200.0000',
          sourcePaymentId: null,
        }),
      );
    });

    it('rejects a refund above net paid', async () => {
      setupRefundTx({ rows: [{ ...cashPayment, amount: '100.0000' }] });

      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-1',
                amount: '150.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow(/exceeds net paid/);
    });

    it('counts legacy linked refunds and new unlinked refunds alike in the cap', async () => {
      // Paid 1000; a legacy refund of -600 carries lineage, a newer one of -200 does not.
      // Net paid = 200, so 250 must be rejected and 200 accepted.
      const rows = [
        cashPayment,
        {
          id: 'r-old',
          expenseId: 'exp-1',
          amount: '-600.0000',
          paymentDate: '2026-07-22',
          sourcePaymentId: 'p1',
          paymentMethodId: 'pm-1',
        },
        {
          id: 'r-new',
          expenseId: 'exp-1',
          amount: '-200.0000',
          paymentDate: '2026-07-23',
          sourcePaymentId: null,
          paymentMethodId: 'pm-2',
        },
      ];
      setupRefundTx({ rows });

      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-1',
                amount: '250.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow(/exceeds net paid/);

      setupRefundTx({ rows });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);
      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-1',
                amount: '200.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).resolves.toBeDefined();
    });

    it('rejects a nonexistent payment method', async () => {
      setupRefundTx();
      await expect(
        service.refund(
          'exp-1',
          {
            refunds: [
              {
                paymentMethodId: 'pm-missing',
                amount: '100.0000',
                refundDate: '2026-07-25',
              },
            ],
          },
          'user-1',
          'admin',
        ),
      ).rejects.toThrow(/not found or inactive/);
    });

    it('rejects an inactive payment method', async () => {
      setupRefundTx();
      txPmRepo.findOne = (jest.fn as unknown as any)().mockResolvedValue(null); // isActive:true filter matches nothing
      await expect(
        service.refund('exp-1', validDto, 'user-1', 'admin'),
      ).rejects.toThrow(/not found or inactive/);
    });

    it('accepts an active method that is not enabled for purchases', async () => {
      setupRefundTx();
      txPmRepo.findOne = (jest.fn as unknown as any)().mockResolvedValue({
        ...cashMethod(),
        useForPurchases: false,
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await expect(
        service.refund('exp-1', validDto, 'user-1', 'admin'),
      ).resolves.toBeDefined();
    });

    it('posts the reversing JE on the submitted method channel, not a source row channel', async () => {
      // Paid entirely by Cash; refund through Bank must post on BANK.
      setupRefundTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-2',
              amount: '300.0000',
              refundDate: '2026-07-25',
            },
          ],
        },
        'user-1',
        'admin',
      );

      expect(posting.postExpenseRefund).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'BANK', amount: '300.00' }),
        txManager,
      );
    });

    it('happy path: persists negative row with the submitted method, posts JE, recomputes aggregates', async () => {
      setupRefundTx();
      expenseService.findOne.mockResolvedValue({
        id: 'exp-1',
        expenseNumber: 'EXP-26-001',
        payments: [],
      } as any);

      const result = await service.refund('exp-1', validDto, 'user-1', 'admin');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);

      expect(txExpenseRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          lock: { mode: 'pessimistic_write' },
        }),
      );

      expect(txPayRepo.save).toHaveBeenCalledTimes(1);
      expect(txPayRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          expenseId: 'exp-1',
          paymentMethodId: 'pm-1',
          amount: '-300.0000',
          paymentDate: '2026-07-25',
          reference: 'REF-R1',
          sourcePaymentId: null,
        }),
      );

      expect(posting.postExpenseRefund).toHaveBeenCalledTimes(1);
      expect(posting.postExpenseRefund).toHaveBeenCalledWith(
        {
          expenseId: 'exp-1',
          refundRowId: 'pay-1',
          expenseAccountId: 'acc-1',
          channel: 'CASH',
          paymentMethodId: 'pm-1',
          amount: '300.00',
          sourceRef: 'EXP-26-001',
          entryDate: '2026-07-25',
          createdBy: 'admin',
        },
        txManager,
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paidAmount: '700.0000',
          balance: '800.0000',
          paymentStatus: ExpensePaymentStatus.PARTIAL,
        }),
      );

      expect(auditLogService.log).toHaveBeenCalledWith(
        'REFUND',
        'Expense',
        expect.stringContaining('EXP-26-001'),
        expect.objectContaining({
          entityId: 'exp-1',
          userId: 'user-1',
          username: 'admin',
        }),
      );

      expect(expenseService.findOne).toHaveBeenCalledWith('exp-1');
      expect(result).toBeDefined();
    });

    it('sets paymentStatus UNPAID when fully refunded', async () => {
      setupRefundTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '1000.0000',
              refundDate: '2026-07-25',
            },
          ],
        },
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith('exp-1', {
        paidAmount: '0.0000',
        balance: '1500.0000',
        paymentStatus: ExpensePaymentStatus.UNPAID,
        documentStatus: ExpenseDocumentStatus.DRAFT,
      });
    });

    it('uses system as default userId when not provided', async () => {
      setupRefundTx();
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund('exp-1', validDto);

      expect(auditLogService.log).toHaveBeenCalledWith(
        'REFUND',
        'Expense',
        expect.any(String),
        expect.objectContaining({ userId: 'system', username: undefined }),
      );
    });

    it('stays COMPLETED + OVERPAID when the refund leaves net paid above total', async () => {
      // Net paid 1500 on a 1000 expense; refund 200 → net paid 1300, still above total.
      setupRefundTx({
        expenseOverrides: {
          totalAmount: '1000.0000',
          documentStatus: ExpenseDocumentStatus.COMPLETED,
          paymentStatus: ExpensePaymentStatus.OVERPAID,
        },
        rows: [{ ...cashPayment, amount: '1500.0000' }],
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '200.0000',
              refundDate: '2026-07-25',
            },
          ],
        } as any,
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paymentStatus: ExpensePaymentStatus.OVERPAID,
          documentStatus: ExpenseDocumentStatus.COMPLETED,
        }),
      );
    });

    it('stays COMPLETED and becomes PAID when the refund lands net paid exactly on total', async () => {
      // Net paid 1500 on a 1000 expense; refund 500 → net paid exactly 1000.
      setupRefundTx({
        expenseOverrides: {
          totalAmount: '1000.0000',
          documentStatus: ExpenseDocumentStatus.COMPLETED,
          paymentStatus: ExpensePaymentStatus.OVERPAID,
        },
        rows: [{ ...cashPayment, amount: '1500.0000' }],
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '500.0000',
              refundDate: '2026-07-25',
            },
          ],
        } as any,
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paymentStatus: ExpensePaymentStatus.PAID,
          documentStatus: ExpenseDocumentStatus.COMPLETED,
        }),
      );
    });

    it('reopens to DRAFT + PARTIAL when net paid falls between zero and total', async () => {
      // Net paid 1000 on a 1000 expense; refund 400 → net paid 600.
      setupRefundTx({
        expenseOverrides: {
          totalAmount: '1000.0000',
          documentStatus: ExpenseDocumentStatus.COMPLETED,
          paymentStatus: ExpensePaymentStatus.PAID,
        },
        rows: [{ ...cashPayment, amount: '1000.0000' }],
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '400.0000',
              refundDate: '2026-07-25',
            },
          ],
        } as any,
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paidAmount: '600.0000',
          paymentStatus: ExpensePaymentStatus.PARTIAL,
          documentStatus: ExpenseDocumentStatus.DRAFT,
        }),
      );
    });

    it('reopens to DRAFT + UNPAID when the refund returns net paid to zero', async () => {
      // Net paid 1000 on a 1000 expense; refund the whole 1000 → net paid 0.
      setupRefundTx({
        expenseOverrides: {
          totalAmount: '1000.0000',
          documentStatus: ExpenseDocumentStatus.COMPLETED,
          paymentStatus: ExpensePaymentStatus.PAID,
        },
        rows: [{ ...cashPayment, amount: '1000.0000' }],
      });
      expenseService.findOne.mockResolvedValue({ id: 'exp-1' } as any);

      await service.refund(
        'exp-1',
        {
          refunds: [
            {
              paymentMethodId: 'pm-1',
              amount: '1000.0000',
              refundDate: '2026-07-25',
            },
          ],
        } as any,
        'user-1',
        'admin',
      );

      expect(txExpenseRepo.update).toHaveBeenCalledWith(
        'exp-1',
        expect.objectContaining({
          paidAmount: '0.0000',
          paymentStatus: ExpensePaymentStatus.UNPAID,
          documentStatus: ExpenseDocumentStatus.DRAFT,
        }),
      );
    });
  });
});
