ALTER TABLE "Notification"
ADD COLUMN "data" JSONB;

CREATE TABLE "AdminAccessAudit" (
    "id" SERIAL NOT NULL,
    "targetAdminId" INTEGER NOT NULL,
    "targetAdminName" TEXT NOT NULL,
    "changedById" INTEGER NOT NULL,
    "changedByName" TEXT NOT NULL,
    "roleBefore" TEXT NOT NULL,
    "roleAfter" TEXT NOT NULL,
    "permissionsAdded" JSONB NOT NULL,
    "permissionsRemoved" JSONB NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAccessAudit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AdminAccessAudit_targetAdminId_idx" ON "AdminAccessAudit"("targetAdminId");
CREATE INDEX "AdminAccessAudit_changedById_idx" ON "AdminAccessAudit"("changedById");
CREATE INDEX "AdminAccessAudit_changedAt_idx" ON "AdminAccessAudit"("changedAt");

CREATE FUNCTION prevent_admin_access_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Admin access audit records are append-only';
    RETURN NULL;
END;
$$;

CREATE TRIGGER "AdminAccessAudit_no_update_or_delete"
BEFORE UPDATE OR DELETE ON "AdminAccessAudit"
FOR EACH ROW EXECUTE FUNCTION prevent_admin_access_audit_mutation();

CREATE TRIGGER "AdminAccessAudit_no_truncate"
BEFORE TRUNCATE ON "AdminAccessAudit"
FOR EACH STATEMENT EXECUTE FUNCTION prevent_admin_access_audit_mutation();
