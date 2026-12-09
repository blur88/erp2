import {
  Entity,
  Column,
  Index,
  ManyToOne,
  JoinColumn,
  OneToMany,
  BeforeInsert,
} from 'typeorm';
import {
  IsString,
  IsBoolean,
  IsOptional,
  IsEnum,
  MaxLength,
  IsDecimal,
  Min,
  IsDate,
} from 'class-validator';
import { BaseEntity } from './base.entity';
import type { Supplier } from './supplier.entity';
import type { PurchaseOrderItem } from './purchase-order-item.entity';
import type { VendorPayment } from './vendor-payment.entity';
import {
  toMinorUnits,
  quantizeToCents,
  formatScale4,
} from '../../common/utils/money';

export enum PurchaseOrderStatus {
  DRAFT = 'DRAFT',
  READY = 'READY',
  RECEIVED = 'RECEIVED',
  CANCELLED = 'CANCELLED',
}

export enum PurchaseOrderPaymentStatus {
  UNPAID = 'UNPAID',
  PARTIAL = 'PARTIAL',
  PAID = 'PAID',
  OVERPAID = 'OVERPAID',
}

/**
 * Purchase Order entity for managing supplier orders
 * Supports comprehensive order tracking and procurement management
 */
@Entity('purchase_orders')
@Index(['orderNumber'], { unique: true })
@Index(['supplierId'])
@Index(['orderDate'])
@Index(['status'])
@Index(['paymentStatus'])
// Trigram index for fuzzy search (#960) — see product.entity.ts for why
// synchronize:false and the `as any` cast are required.
@Index('idx_purchase_orders_ordernumber_trgm', ['orderNumber'], {
  synchronize: false,
} as any)
export class PurchaseOrder extends BaseEntity {
  @Column({
    type: 'varchar',
    length: 30,
    unique: true,
    comment: 'Unique purchase order number',
  })
  @IsString()
  @MaxLength(30)
  orderNumber: string;

  @Column({
    type: 'date',
    comment: 'Purchase order date',
  })
  @IsDate()
  orderDate: Date;

  @Column({
    type: 'date',
    nullable: true,
    comment: 'Date goods were received (set on RECEIVED transition)',
  })
  @IsOptional()
  @IsDate()
  receivedDate?: Date | null;

  // Financial Information
  @Column({
    type: 'decimal',
    precision: 15,
    scale: 4,
    default: 0,
    comment: 'Subtotal amount (before tax and discounts)',
  })
  @IsDecimal({ decimal_digits: '0,2' })
  @Min(0)
  subtotal: number;

  @Column({
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 0,
    comment: 'Discount percentage',
  })
  @IsDecimal({ decimal_digits: '0,2' })
  @Min(0)
  discountPercent: number;

  @Column({
    type: 'decimal',
    precision: 15,
    scale: 4,
    default: 0,
    comment: 'Discount amount',
  })
  @IsDecimal({ decimal_digits: '0,2' })
  @Min(0)
  discountAmount: number;

  @Column({
    type: 'decimal',
    precision: 15,
    scale: 4,
    default: 0,
    comment: 'Shipping/freight charges',
  })
  @IsDecimal({ decimal_digits: '0,2' })
  @Min(0)
  shippingAmount: number;

  @Column({
    type: 'decimal',
    precision: 15,
    scale: 4,
    default: 0,
    comment: 'Total order amount',
  })
  // Scale-4 decimal string; @Min cannot apply to a string (class-validator's min
  // returns false unconditionally), so the floor lives in the DTOs via
  // IsMoneyAtLeast. See common/utils/money.ts.
  @IsDecimal({ decimal_digits: '0,2' })
  totalAmount: string;

  @Column({
    type: 'decimal',
    precision: 15,
    scale: 4,
    default: 0,
    comment: 'Total amount paid',
  })
  @IsDecimal({ decimal_digits: '0,2' })
  paidAmount: string;

  @Column({
    type: 'enum',
    enum: PurchaseOrderStatus,
    default: PurchaseOrderStatus.DRAFT,
    comment: 'Purchase order lifecycle status',
  })
  @IsEnum(PurchaseOrderStatus)
  status: PurchaseOrderStatus;

  @Column({
    type: 'enum',
    enum: PurchaseOrderPaymentStatus,
    default: PurchaseOrderPaymentStatus.UNPAID,
    comment: 'Derived payment status',
  })
  @IsEnum(PurchaseOrderPaymentStatus)
  paymentStatus: PurchaseOrderPaymentStatus;

  // Additional Information
  @Column({
    type: 'text',
    nullable: true,
    comment: 'Special instructions or notes',
  })
  @IsOptional()
  @IsString()
  notes?: string;

  // Foreign Keys
  @Column({
    type: 'uuid',
    comment: 'Supplier ID',
  })
  supplierId: string;

  // Relationships
  @ManyToOne('Supplier', 'purchaseOrders', {
    onDelete: 'RESTRICT',
    eager: true,
  })
  @JoinColumn({ name: 'supplierId' })
  supplier: Supplier;

  @OneToMany('PurchaseOrderItem', 'purchaseOrder', {
    cascade: true,
    eager: false,
  })
  items: PurchaseOrderItem[];

  @OneToMany('VendorPayment', 'purchaseOrder', {
    cascade: false,
  })
  vendorPayments: VendorPayment[];

  // Computed properties - removed fullDeliveryAddress and isOverdue as related fields were removed

  // Hooks
  @BeforeInsert()
  generateOrderNumber() {
    // Order number will be set by the service using sequential numbering
    // This hook is kept for backward compatibility but does nothing
    // if orderNumber is already set by the service
  }

  // Helper methods
  calculateTotals(): void {
    // Initialize default values
    if (!this.subtotal) {
      this.subtotal = 0;
    }
    if (!this.discountAmount) {
      this.discountAmount = 0;
    }
    if (!this.shippingAmount) {
      this.shippingAmount = 0;
    }

    // Only recalculate subtotal from items if items have totalAmount already set
    // (i.e., items were loaded from database, not newly created)
    if (
      this.items &&
      this.items.length > 0 &&
      this.items[0].totalAmount !== undefined &&
      this.items[0].totalAmount !== 0
    ) {
      const subtotalMinor = this.items
        .map((item) =>
          quantizeToCents(toMinorUnits(String(item.totalAmount || 0))),
        )
        .reduce((a, b) => a + b, 0n);
      this.subtotal = Number(formatScale4(subtotalMinor)) as any;
    }

    const subtotalMinor = quantizeToCents(
      toMinorUnits(String(this.subtotal || 0)),
    );
    const discountMinor =
      this.discountPercent > 0
        ? quantizeToCents(
            (subtotalMinor * toMinorUnits(String(this.discountPercent))) /
              1000000n,
          )
        : 0n;
    const shippingMinor = quantizeToCents(
      toMinorUnits(String(this.shippingAmount || 0)),
    );

    this.discountAmount = Number(formatScale4(discountMinor)) as any;
    this.totalAmount = formatScale4(
      subtotalMinor - discountMinor + shippingMinor,
    ) as any;
  }

  // Get total received quantities for all items
  getTotalReceivedQuantity(): number {
    if (!this.items) return 0;
    return this.items.reduce(
      (sum, item) => sum + Number(item.receivedQuantity),
      0,
    );
  }

  // Get total ordered quantities for all items
  getTotalOrderedQuantity(): number {
    if (!this.items) return 0;
    return this.items.reduce((sum, item) => sum + Number(item.quantity), 0);
  }

  // Check if all items are fully received
  isFullyReceived(): boolean {
    if (!this.items || this.items.length === 0) return false;
    return this.items.every((item) => item.isFullyReceived);
  }
}
