import { Entity, Column, ManyToOne, JoinColumn, Index } from 'typeorm';
import { BaseEntity } from './base.entity';
import type { Supplier } from './supplier.entity';
import type { PurchaseOrder } from './purchase-order.entity';
import type { PaymentMethodEntity } from './payment-method.entity';

@Entity('vendor_payments')
@Index(['supplierId', 'status'])
@Index(['paymentDate'])
// Trigram index for fuzzy search (#960) — see product.entity.ts for why
// synchronize:false and the `as any` cast are required.
@Index('idx_vendor_payments_referencenumber_trgm', ['referenceNumber'], {
  synchronize: false,
} as any)
export class VendorPayment extends BaseEntity {
  @Column({ type: 'uuid' })
  supplierId: string;

  @Column({ type: 'uuid', nullable: true })
  purchaseOrderId: string;

  @Column({ type: 'decimal', precision: 12, scale: 4, default: 0 })
  amount: string;

  @Column({ type: 'date' })
  paymentDate: Date;

  @Column({ type: 'uuid', nullable: true })
  paymentMethodId: string | null;

  @Column({ length: 100, nullable: true })
  referenceNumber: string;

  @Column({ type: 'text', nullable: true })
  notes: string;

  @Column({ length: 20, default: 'pending' })
  status: string; // 'pending', 'completed', 'cancelled', 'refunded'

  // Relations
  @ManyToOne('Supplier', { eager: true })
  @JoinColumn({ name: 'supplierId' })
  supplier: Supplier;

  @ManyToOne('PurchaseOrder', { nullable: true })
  @JoinColumn({ name: 'purchaseOrderId' })
  purchaseOrder: PurchaseOrder;

  @ManyToOne('PaymentMethodEntity', { nullable: true, eager: true })
  @JoinColumn({ name: 'paymentMethodId' })
  paymentMethodEntity: PaymentMethodEntity;
}
