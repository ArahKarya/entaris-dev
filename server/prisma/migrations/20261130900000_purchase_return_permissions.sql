-- E5-R15 (PR-7.12c, owner decision #19): the new permission module purchase_return starts with the
-- rights each role holds on purchase_invoice, once, for EVERY role (custom roles too). BACKFILL_MODULES
-- (constants/modules.ts, services/rbacSeed.ts) only fills system roles and only while the module has
-- no row, so it cannot do this. role_permissions is created by loose SQL
-- (20260605b_rbac_dynamic_roles.sql, UNIQUE (role_id, module)), so this copy is loose SQL as well.
-- Idempotent: a role that already has a purchase_return row keeps it. On a fresh database the table
-- is empty here and ensureRbacSeed gives the system roles their default matrix at boot.
INSERT INTO role_permissions (id, role_id, module, can_view, can_edit)
SELECT gen_random_uuid()::text, rp.role_id, 'purchase_return', rp.can_view, rp.can_edit
FROM role_permissions rp
WHERE rp.module = 'purchase_invoice'
ON CONFLICT (role_id, module) DO NOTHING;
