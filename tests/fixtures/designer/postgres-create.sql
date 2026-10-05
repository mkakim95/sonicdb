CREATE TABLE "designer_fixture"."invoices" (
    "id" bigint GENERATED ALWAYS AS IDENTITY,
    "number" text NOT NULL,
    "issued_on" date DEFAULT CURRENT_DATE NOT NULL,
    "order_id" bigint,
    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoices_number_key" UNIQUE ("number"),
    CONSTRAINT "invoices_order_fkey" FOREIGN KEY ("order_id") REFERENCES "designer_fixture"."orders" ("id") ON DELETE SET NULL,
    CONSTRAINT "invoices_issued_check" CHECK (issued_on > '2000-01-01')
);
CREATE INDEX "invoices_issued_idx" ON "designer_fixture"."invoices" USING btree ("issued_on");
COMMENT ON TABLE "designer_fixture"."invoices" IS E'Issued invoices';
