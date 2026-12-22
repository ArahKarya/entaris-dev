-- E8-R3 (PR-10.F1): map the role ASSET_DISPOSAL_GAIN_LOSS to 8.6 "Laba/Rugi Disposisi Aset" (step 10 #2:
-- one account for gains and losses). Data only. Acts only while the role has no mapping at all and 8.6
-- is the seeded account: an active expense detail account with that name. A tenant's own 8.6, a group,
-- or a mapping the accountant chose is left alone; the accountant then maps the role in Settings.
-- A new database gets the mapping from prisma/seed.ts (seedAssetDisposal.ts, same conditions).
INSERT INTO "system_account_mappings" (id, role, account_id, sort_order, created_at, updated_at)
SELECT gen_random_uuid()::text, 'ASSET_DISPOSAL_GAIN_LOSS', a.id, 0, now(), now()
  FROM "accounts" a
 WHERE a."accountNumber" = '8.6'
   AND a.name = 'Laba/Rugi Disposisi Aset'
   AND a."rootType" = 'EXPENSE'
   AND a."isGroup" = false
   AND a."isActive" = true
   AND NOT EXISTS (SELECT 1 FROM "system_account_mappings" m WHERE m.role = 'ASSET_DISPOSAL_GAIN_LOSS');
