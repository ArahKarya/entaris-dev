-- E5-R6 / E4-R10 (PR-8.F1): a deposit refund becomes a Payment row of its own type (plan step 8
-- §2.6). VendorDepositRefund brings money in (the Supplier pays the deposit back), and
-- CustomerDepositRefund takes money out. Its own folder so no later statement in the same transaction
-- uses the new values (the CHECK of 20261201010000_payment_source_link does). Nothing writes them
-- until the deposit refund Payment (PR-8.D3a).
ALTER TYPE "PaymentType" ADD VALUE IF NOT EXISTS 'VendorDepositRefund';
ALTER TYPE "PaymentType" ADD VALUE IF NOT EXISTS 'CustomerDepositRefund';
