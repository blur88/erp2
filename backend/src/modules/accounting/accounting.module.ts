import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChartOfAccount } from './entities/chart-of-account.entity';
import { AccountingSettings } from './entities/accounting-settings.entity';
import { JournalEntry } from './entities/journal-entry.entity';
import { JournalEntryLine } from './entities/journal-entry-line.entity';
import { Expense } from './entities/expense.entity';
import { ExpensePayment } from './entities/expense-payment.entity';
import { PaymentMethodAccountMapping } from './entities/payment-method-account-mapping.entity';
import { BalanceSheetAccountGroup } from './entities/balance-sheet-account-group.entity';
import { PaymentMethodEntity } from '../../database/entities/payment-method.entity';
import { SettingsModule } from '../settings/settings.module';
import { AccountingLookupService } from './services/accounting-lookup.service';
import { AccountingPostingService } from './services/accounting-posting.service';
import { AccountBalanceService } from './services/account-balance.service';
import { ChartOfAccountService } from './services/chart-of-account.service';
import { AccountingSettingsService } from './services/accounting-settings.service';
import { JournalEntryService } from './services/journal-entry.service';
import { GeneralLedgerService } from './services/general-ledger.service';
import { TrialBalanceService } from './services/trial-balance.service';
import { ProfitAndLossService } from './services/profit-and-loss.service';
import { BalanceSheetService } from './services/balance-sheet.service';
import { AccountingSeederService } from './services/accounting-seeder.service';
import { ChartOfAccountController } from './controllers/chart-of-account.controller';
import { AccountingSettingsController } from './controllers/accounting-settings.controller';
import { JournalEntryController } from './controllers/journal-entry.controller';
import { GeneralLedgerController } from './controllers/general-ledger.controller';
import { TrialBalanceController } from './controllers/trial-balance.controller';
import { ProfitAndLossController } from './controllers/profit-and-loss.controller';
import { BalanceSheetController } from './controllers/balance-sheet.controller';
import { ExpenseController } from './controllers/expense.controller';
import { FormBController } from './controllers/form-b.controller';
import { FormBMappingController } from './controllers/form-b-mapping.controller';
import { PaymentMethodMappingController } from './controllers/payment-method-mapping.controller';
import { BalanceSheetGroupController } from './controllers/balance-sheet-group.controller';
import { ExpenseService } from './services/expense.service';
import { ExpensePaymentService } from './services/expense-payment.service';
import { FormBService } from './services/form-b.service';
import { FormBMappingService } from './services/form-b-mapping.service';
import { PaymentMethodMappingService } from './services/payment-method-mapping.service';
import { BalanceSheetGroupService } from './services/balance-sheet-group.service';
import { ACCOUNTING_POSTING_PORT } from '../../common/accounting-posting/accounting-posting.port';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ChartOfAccount,
      AccountingSettings,
      JournalEntry,
      JournalEntryLine,
      Expense,
      ExpensePayment,
      PaymentMethodAccountMapping,
      PaymentMethodEntity,
      BalanceSheetAccountGroup,
    ]),
    SettingsModule,
  ],
  controllers: [
    ChartOfAccountController,
    AccountingSettingsController,
    JournalEntryController,
    GeneralLedgerController,
    TrialBalanceController,
    ProfitAndLossController,
    BalanceSheetController,
    ExpenseController,
    FormBController,
    FormBMappingController,
    PaymentMethodMappingController,
    BalanceSheetGroupController,
  ],
  providers: [
    AccountingLookupService,
    AccountingPostingService,
    AccountBalanceService,
    ChartOfAccountService,
    AccountingSettingsService,
    JournalEntryService,
    GeneralLedgerService,
    TrialBalanceService,
    ProfitAndLossService,
    BalanceSheetService,
    AccountingSeederService,
    ExpenseService,
    ExpensePaymentService,
    FormBService,
    FormBMappingService,
    PaymentMethodMappingService,
    BalanceSheetGroupService,
    { provide: ACCOUNTING_POSTING_PORT, useExisting: AccountingPostingService },
  ],
  exports: [
    ACCOUNTING_POSTING_PORT,
    AccountingLookupService,
    PaymentMethodMappingService,
  ],
})
export class AccountingModule {}
