-- ============================================================================
-- Gorkha Origins Management Console — Supabase PostgreSQL Schema
-- Run this entire script once in your Supabase Dashboard -> SQL Editor.
-- Also remember to go to Authentication -> Providers -> Email (or Sign In settings)
-- and DISABLE "Allow new users to sign up" so only your Owner account can log in.
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Product Catalog
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null default 'Produce',
  unit text not null default 'kg',
  default_sell_price numeric(12,2) not null default 0,
  low_stock_alert numeric(12,3) not null default 5,
  created_at timestamptz not null default now()
);

-- 2. Farmers / Producers Directory
create table if not exists public.farmers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  contact text not null default '',
  village text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now()
);

-- 3. Inventory Batches (Purchases from Farmers / Producers)
create table if not exists public.inventory_batches (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  farmer_id uuid references public.farmers(id) on delete set null,
  farmer_name text not null,
  farmer_contact text not null default '',
  qty_bought numeric(12,3) not null check (qty_bought > 0),
  qty_remaining numeric(12,3) not null check (qty_remaining >= 0),
  buy_price_per_unit numeric(12,2) not null check (buy_price_per_unit >= 0),
  total_buy_cost numeric(12,2) not null check (total_buy_cost >= 0),
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending')),
  purchase_date date not null default current_date,
  notes text not null default '',
  created_at timestamptz not null default now()
);

-- 4. Sales Orders / Bills
create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  bill_number text not null,
  customer_name text not null default 'Walk-in Customer',
  customer_contact text not null default '',
  payment_mode text not null default 'UPI',
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending')),
  total_revenue numeric(12,2) not null default 0,
  total_cost numeric(12,2) not null default 0,
  total_profit numeric(12,2) not null default 0,
  sale_date date not null default current_date,
  notes text not null default '',
  created_at timestamptz not null default now()
);

-- 5. Sale Line Items (Tracks exact FIFO batch cost & profit per item)
create table if not exists public.sale_items (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null,
  qty_sold numeric(12,3) not null check (qty_sold > 0),
  sell_price_per_unit numeric(12,2) not null check (sell_price_per_unit >= 0),
  line_revenue numeric(12,2) not null,
  line_cost numeric(12,2) not null,
  line_profit numeric(12,2) not null,
  batch_allocations jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

-- 6. Printing, Xerox & Online Form Work Log (Separate Profit Stream)
create table if not exists public.print_jobs (
  id uuid primary key default gen_random_uuid(),
  work_date date not null default current_date,
  service_type text not null default 'Form Work',
  work_title text not null,
  bw_pages integer not null default 0 check (bw_pages >= 0),
  color_pages integer not null default 0 check (color_pages >= 0),
  customer_name text not null default 'Walk-in Customer',
  customer_contact text not null default '',
  charge_amount numeric(12,2) not null default 0 check (charge_amount >= 0),
  cost_amount numeric(12,2) not null default 0 check (cost_amount >= 0),
  profit_amount numeric(12,2) not null default 0,
  payment_mode text not null default 'Cash',
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending')),
  file_name text not null default '',
  file_preview text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now()
);

-- Helpful Indexes
create index if not exists idx_batches_product on public.inventory_batches(product_id);
create index if not exists idx_batches_farmer on public.inventory_batches(farmer_id);
create index if not exists idx_batches_date on public.inventory_batches(purchase_date desc);
create index if not exists idx_sales_date on public.sales(sale_date desc);
create index if not exists idx_sale_items_sale on public.sale_items(sale_id);
create index if not exists idx_print_jobs_date on public.print_jobs(work_date desc);

-- Enable Row Level Security (RLS) on all tables
alter table public.products enable row level security;
alter table public.farmers enable row level security;
alter table public.inventory_batches enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;
alter table public.print_jobs enable row level security;

-- Drop existing policies if re-running script
drop policy if exists "Authenticated owner access" on public.products;
drop policy if exists "Authenticated owner access" on public.farmers;
drop policy if exists "Authenticated owner access" on public.inventory_batches;
drop policy if exists "Authenticated owner access" on public.sales;
drop policy if exists "Authenticated owner access" on public.sale_items;
drop policy if exists "Authenticated owner access" on public.print_jobs;

-- Only signed-in users can read or modify records
create policy "Authenticated owner access" on public.products
  for all to authenticated using (true) with check (true);

create policy "Authenticated owner access" on public.farmers
  for all to authenticated using (true) with check (true);

create policy "Authenticated owner access" on public.inventory_batches
  for all to authenticated using (true) with check (true);

create policy "Authenticated owner access" on public.sales
  for all to authenticated using (true) with check (true);

create policy "Authenticated owner access" on public.sale_items
  for all to authenticated using (true) with check (true);

create policy "Authenticated owner access" on public.print_jobs
  for all to authenticated using (true) with check (true);
