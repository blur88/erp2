import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SupplierService } from './supplier.service';
import {
  Supplier,
  SupplierType,
} from '../../../database/entities/supplier.entity';
import { PurchaseOrder } from '../../../database/entities/purchase-order.entity';

import { VendorPayment } from '../../../database/entities/vendor-payment.entity';
import { AuditLogService } from '../../audit-logs/services';
import { UserRole } from '../../../database/entities/user.entity';

describe('SupplierService', () => {
  let service: SupplierService;
  let supplierRepository: any;
  let purchaseOrderRepository: any;
  let vendorPaymentRepository: any;

  const createSupplier = (
    id: string,
    overrides: Partial<Supplier> = {},
  ): Supplier =>
    ({
      id,
      type: SupplierType.LOCAL,
      companyName: `Supplier ${id}`,
      contactPerson: `Contact ${id}`,
      phone: '0123456789',
      email: null,
      billingStreetAddress: null,
      billingStreetAddress2: null,
      billingCity: null,
      billingState: null,
      billingPostalCode: null,
      billingCountry: null,
      shippingStreetAddress: null,
      shippingStreetAddress2: null,
      shippingCity: null,
      shippingState: null,
      shippingPostalCode: null,
      shippingCountry: null,
      totalPurchases: 125.5,
      totalOrders: 4,
      averageOrderValue: 31.375,
      lastPurchaseDate: null,
      firstPurchaseDate: null,
      notes: null,
      isActive: true,
      createdAt: new Date('2026-04-05T00:00:00.000Z'),
      updatedAt: new Date('2026-04-05T00:00:00.000Z'),
      deletedAt: null,
      ...overrides,
    }) as Supplier;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SupplierService,
        {
          provide: getRepositoryToken(Supplier),
          useValue: {
            createQueryBuilder: (jest.fn as unknown as any)(),
          },
        },
        {
          provide: getRepositoryToken(PurchaseOrder),
          useValue: {
            findAndCount: (jest.fn as unknown as any)(),
          },
        },

        {
          provide: getRepositoryToken(VendorPayment),
          useValue: {
            findAndCount: (jest.fn as unknown as any)(),
          },
        },
        {
          provide: AuditLogService,
          useValue: { log: (jest.fn as unknown as any)() },
        },
      ],
    }).compile();

    service = module.get(SupplierService);
    supplierRepository = module.get(getRepositoryToken(Supplier));
    purchaseOrderRepository = module.get(getRepositoryToken(PurchaseOrder));
    vendorPaymentRepository = module.get(getRepositoryToken(VendorPayment));
  });

  describe('findAll', () => {
    it('returns paginated suppliers with customer-style metadata and billing/shipping fields', async () => {
      const qb = {
        andWhere: (jest.fn as unknown as any)().mockReturnThis(),
        orderBy: (jest.fn as unknown as any)().mockReturnThis(),
        addOrderBy: (jest.fn as unknown as any)().mockReturnThis(),
        skip: (jest.fn as unknown as any)().mockReturnThis(),
        take: (jest.fn as unknown as any)().mockReturnThis(),
        getManyAndCount: (jest.fn as unknown as any)().mockResolvedValue([
          [
            createSupplier('1', {
              email: 'supplier@example.com',
              billingStreetAddress: '12 Billing Road',
              billingCity: 'Billing City',
              shippingStreetAddress: '34 Shipping Road',
              shippingCity: 'Shipping City',
            }),
            createSupplier('2'),
          ],
          17,
        ]),
      };
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      const result = await service.findAll({
        search: 'Supplier',
        page: 2,
        limit: 10,
      });

      expect(qb.skip).toHaveBeenCalledWith(10);
      expect(qb.take).toHaveBeenCalledWith(10);
      expect(qb.getManyAndCount).toHaveBeenCalled();
      expect(result).toEqual({
        data: expect.arrayContaining([
          expect.objectContaining({
            id: '1',
            companyName: 'Supplier 1',
            email: 'supplier@example.com',
            billingStreetAddress: '12 Billing Road',
            billingCity: 'Billing City',
            shippingStreetAddress: '34 Shipping Road',
            shippingCity: 'Shipping City',
          }),
          expect.objectContaining({ id: '2', companyName: 'Supplier 2' }),
        ]),
        meta: { total: 17, page: 2, limit: 10 },
      });
    });
  });

  describe('sort resolution', () => {
    const createSortQb = () => ({
      andWhere: (jest.fn as unknown as any)().mockReturnThis(),
      orderBy: (jest.fn as unknown as any)().mockReturnThis(),
      addOrderBy: (jest.fn as unknown as any)().mockReturnThis(),
      skip: (jest.fn as unknown as any)().mockReturnThis(),
      take: (jest.fn as unknown as any)().mockReturnThis(),
      getManyAndCount: (jest.fn as unknown as any)().mockResolvedValue([[], 0]),
    });

    it('orders by companyName ASC when sortBy is absent', async () => {
      const qb = createSortQb();
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      await service.findAll({} as any);

      expect(qb.orderBy).toHaveBeenCalledWith('supplier.companyName', 'ASC');
      expect(qb.addOrderBy).not.toHaveBeenCalled();
    });

    it('forces companyName ASC for an invalid sortBy, ignoring the requested order', async () => {
      const qb = createSortQb();
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      await service.findAll({ sortBy: 'bogus', sortOrder: 'DESC' } as any);

      expect(qb.orderBy).toHaveBeenCalledWith('supplier.companyName', 'ASC');
    });

    it('does not add a redundant tiebreaker when an invalid sortBy falls back', async () => {
      const qb = createSortQb();
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      await service.findAll({ sortBy: 'bogus', sortOrder: 'DESC' } as any);

      expect(qb.addOrderBy).not.toHaveBeenCalled();
    });

    it('still adds the companyName tiebreaker for a valid non-companyName sortBy', async () => {
      const qb = createSortQb();
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      await service.findAll({
        sortBy: 'totalPurchases',
        sortOrder: 'DESC',
      } as any);

      expect(qb.orderBy).toHaveBeenCalledWith(
        'supplier.totalPurchases',
        'DESC',
      );
      expect(qb.addOrderBy).toHaveBeenCalledWith('supplier.companyName', 'ASC');
    });

    it('honours sortOrder for a valid sortBy', async () => {
      const qb = createSortQb();
      supplierRepository.createQueryBuilder.mockReturnValue(qb as any);

      await service.findAll({
        sortBy: 'companyName',
        sortOrder: 'DESC',
      } as any);

      expect(qb.orderBy).toHaveBeenCalledWith('supplier.companyName', 'DESC');
      expect(qb.addOrderBy).not.toHaveBeenCalled();
    });
  });

  describe('searchGlobal', () => {
    it('exact supplier name match scores SCORE_EXACT_NAME + BOOST_SUPPLIER + BOOST_EXACT_MATCH', async () => {
      supplierRepository.createQueryBuilder.mockReturnValue({
        addSelect: (jest.fn as unknown as any)().mockReturnThis(),
        where: (jest.fn as unknown as any)().mockReturnThis(),
        andWhere: (jest.fn as unknown as any)().mockReturnThis(),
        orderBy: (jest.fn as unknown as any)().mockReturnThis(),
        setParameter: (jest.fn as unknown as any)().mockReturnThis(),
        take: (jest.fn as unknown as any)().mockReturnThis(),
        getMany: (jest.fn as unknown as any)().mockResolvedValue([
          {
            id: 'sup-1',
            companyName: 'Acme Supplies',
            phone: '0123456789',
          },
        ]),
      } as any);

      const results = await service.searchGlobal('Acme Supplies', {
        role: UserRole.ADMIN,
      } as any);

      expect(results[0]).toMatchObject({
        type: 'supplier',
        id: 'sup-1',
        label: 'Acme Supplies',
        description: '0123456789',
        route: '/purchasing/suppliers/sup-1',
      });
      expect(results[0].score).toBe(122);
    });
  });

  describe('getSupplierPurchaseOrders', () => {
    it('applies skip/take and returns meta.total', async () => {
      const findAndCount = purchaseOrderRepository.findAndCount as any;
      findAndCount.mockResolvedValue([[{ id: 'po1' }], 80]);

      const result = await service.getSupplierPurchaseOrders('sup-1', {
        page: 2,
        limit: 25,
      } as any);

      expect(findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { supplierId: 'sup-1' },
          skip: 25,
          take: 25,
        }),
      );
      expect(result).toEqual({ data: [{ id: 'po1' }], meta: { total: 80 } });
    });

    it('omits skip/take when page/limit are absent (full set)', async () => {
      const findAndCount = purchaseOrderRepository.findAndCount as any;
      findAndCount.mockResolvedValue([[{ id: 'po1' }], 80]);

      const result = await service.getSupplierPurchaseOrders('sup-1');

      const arg = findAndCount.mock.calls[0][0];
      expect(arg.skip).toBeUndefined();
      expect(arg.take).toBeUndefined();
      expect(result).toEqual({ data: [{ id: 'po1' }], meta: { total: 80 } });
    });
  });

  describe('getSupplierPayments', () => {
    it('applies skip/take and returns meta.total', async () => {
      const findAndCount = vendorPaymentRepository.findAndCount as any;
      findAndCount.mockResolvedValue([[{ id: 'vp1' }], 60]);

      const result = await service.getSupplierPayments('sup-1', {
        page: 2,
        limit: 10,
      } as any);

      expect(findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { supplierId: 'sup-1' },
          skip: 10,
          take: 10,
        }),
      );
      expect(result).toEqual({ data: [{ id: 'vp1' }], meta: { total: 60 } });
    });

    it('omits skip/take when page/limit are absent (full set)', async () => {
      const findAndCount = vendorPaymentRepository.findAndCount as any;
      findAndCount.mockResolvedValue([[{ id: 'vp1' }], 60]);

      const result = await service.getSupplierPayments('sup-1');

      const arg = findAndCount.mock.calls[0][0];
      expect(arg.skip).toBeUndefined();
      expect(arg.take).toBeUndefined();
      expect(result).toEqual({ data: [{ id: 'vp1' }], meta: { total: 60 } });
    });

    it('getSupplierPayments orders by paymentDate DESC with deterministic tie-breakers', async () => {
      vendorPaymentRepository.findAndCount.mockResolvedValue([[], 0]);

      await service.getSupplierPayments('supplier-1', {});

      expect(vendorPaymentRepository.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          order: { paymentDate: 'DESC', createdAt: 'DESC', id: 'DESC' },
        }),
      );
    });
  });
});
