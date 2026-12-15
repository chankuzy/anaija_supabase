-- Anaija Verified · migration 01 · vendors, curated catalogue, funded Shishi redemption options, orders, audit.
-- Nothing is seeded and nothing is active. Money is in kobo (1 naira = 100 kobo). No global Shishi-to-naira rate exists:
-- every redemption option is an explicit per-product policy with its own limits and budget.
begin;

do $$ begin
  if to_regclass('public.users') is null or to_regclass('public.shishi_ledger') is null
     or to_regclass('public.platform_audit_log') is null then
    raise exception 'Verified preflight failed: users / shishi_ledger / platform_audit_log missing';
  end if;
end $$;

create table if not exists public.verified_vendors (
  id bigint generated always as identity primary key,
  name text not null check (length(trim(name)) between 2 and 120),
  contact_name text, phone text, email text, address text, notes text,
  status text not null default 'vetting' check (status in ('vetting','active','suspended')),
  created_by bigint references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.verified_products (
  id bigint generated always as identity primary key,
  vendor_id bigint not null references public.verified_vendors(id),
  title text not null check (length(trim(title)) between 2 and 160),
  description text,
  category text,
  images jsonb not null default '[]'::jsonb,
  cost_kobo bigint not null check (cost_kobo >= 0),   -- negotiated vendor cost: staff only, never exposed publicly
  price_kobo bigint not null check (price_kobo > 0),  -- full naira price
  stock int not null default 0 check (stock >= 0),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists verified_products_active_idx on public.verified_products (active, id desc);

create table if not exists public.verified_redemption_options (
  id bigint generated always as identity primary key,
  product_id bigint not null references public.verified_products(id),
  label text not null check (length(trim(label)) between 2 and 80),
  shishi_amount bigint not null check (shishi_amount > 0),
  cash_kobo bigint not null check (cash_kobo >= 0),        -- 0 = fully paid in Shishi
  per_user_limit int check (per_user_limit is null or per_user_limit > 0),
  budget_shishi bigint check (budget_shishi is null or budget_shishi > 0),  -- total Shishi this option may absorb
  active boolean not null default false,
  starts_at timestamptz, ends_at timestamptz,
  created_by bigint references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists verified_options_product_idx on public.verified_redemption_options (product_id);

create table if not exists public.verified_orders (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id),
  product_id bigint not null references public.verified_products(id),
  option_id bigint references public.verified_redemption_options(id),
  idempotency_key text not null unique,
  unit_price_kobo bigint not null,
  cash_kobo bigint not null check (cash_kobo >= 0),
  shishi_amount bigint not null check (shishi_amount >= 0),
  status text not null check (status in ('awaiting_payment','paid','processing','shipped','delivered','cancelled','disputed','refunded')),
  recipient_name text not null, recipient_phone text not null, delivery_address text not null, delivery_city text not null,
  delivery_note text, tracking_ref text,
  payment_confirmed_at timestamptz, payment_confirmed_by bigint references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint verified_orders_pay_chk check (cash_kobo > 0 or shishi_amount > 0)
);
create index if not exists verified_orders_user_idx on public.verified_orders (user_id, id desc);
create index if not exists verified_orders_status_idx on public.verified_orders (status, id desc);
create index if not exists verified_orders_option_idx on public.verified_orders (option_id) where option_id is not null;

create table if not exists public.verified_order_events (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.verified_orders(id),
  actor_id bigint references public.users(id),
  from_status text, to_status text not null, note text,
  created_at timestamptz not null default now()
);
create index if not exists verified_events_order_idx on public.verified_order_events (order_id, id);

-- Place an order. One transaction: validates, enforces option limits and budget, debits Shishi, decrements stock.
create or replace function public.verified_place_order(
  p_user bigint, p_product bigint, p_option bigint, p_idem text,
  p_name text, p_phone text, p_address text, p_city text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  pr public.verified_products; opt public.verified_redemption_options; ex public.verified_orders;
  k text; oid bigint; used bigint; cash bigint; shi bigint; st text;
begin
  if p_idem is null or length(p_idem) < 8 then raise exception 'idempotency_key_required'; end if;
  k := p_user || ':' || p_idem;
  select * into ex from verified_orders where idempotency_key = k;
  if found then
    return jsonb_build_object('order_id', ex.id, 'status', ex.status, 'cash_kobo', ex.cash_kobo, 'shishi_amount', ex.shishi_amount, 'duplicate', true);
  end if;

  if length(trim(coalesce(p_name, ''))) not between 2 and 100 or length(trim(coalesce(p_phone, ''))) not between 7 and 20
     or length(trim(coalesce(p_address, ''))) not between 5 and 300 or length(trim(coalesce(p_city, ''))) not between 2 and 80 then
    raise exception 'delivery_details_required';
  end if;
  if not exists (select 1 from users where id = p_user and is_active and deleted_at is null) then raise exception 'user_ineligible'; end if;

  select * into pr from verified_products where id = p_product for update;
  if not found or not pr.active
     or not exists (select 1 from verified_vendors where id = pr.vendor_id and status = 'active') then
    raise exception 'product_unavailable';
  end if;
  if pr.stock < 1 then raise exception 'out_of_stock'; end if;

  if p_option is null then
    cash := pr.price_kobo; shi := 0;
  else
    if not coalesce((select value = 'true'::jsonb from shishi_config where key = 'economy_enabled'), false) then
      raise exception 'economy_disabled';
    end if;
    select * into opt from verified_redemption_options where id = p_option and product_id = p_product for update;
    if not found or not opt.active
       or (opt.starts_at is not null and now() < opt.starts_at) or (opt.ends_at is not null and now() >= opt.ends_at) then
      raise exception 'option_unavailable';
    end if;
    if opt.cash_kobo >= pr.price_kobo then raise exception 'option_invalid'; end if;
    if opt.per_user_limit is not null then
      select count(*) into used from verified_orders where user_id = p_user and option_id = opt.id and status not in ('cancelled','refunded');
      if used >= opt.per_user_limit then raise exception 'user_limit'; end if;
    end if;
    if opt.budget_shishi is not null then
      select coalesce(sum(shishi_amount), 0) into used from verified_orders where option_id = opt.id and status not in ('cancelled','refunded');
      if used + opt.shishi_amount > opt.budget_shishi then raise exception 'budget_exhausted'; end if;
    end if;
    cash := opt.cash_kobo; shi := opt.shishi_amount;
  end if;

  st := case when cash > 0 then 'awaiting_payment' else 'paid' end;
  insert into verified_orders (user_id, product_id, option_id, idempotency_key, unit_price_kobo, cash_kobo, shishi_amount, status,
                               recipient_name, recipient_phone, delivery_address, delivery_city)
  values (p_user, p_product, p_option, k, pr.price_kobo, cash, shi, st,
          trim(p_name), trim(p_phone), trim(p_address), trim(p_city))
  returning id into oid;

  if shi > 0 then
    -- raises insufficient_balance when the wallet can't cover it, which rolls the whole order back
    perform shishi_post(p_user, 'debit', -shi, 0, 'contribution', null, 'verified_order', oid::text, 'order:debit:' || oid);
  end if;
  update verified_products set stock = stock - 1, updated_at = now() where id = pr.id;
  insert into verified_order_events (order_id, actor_id, from_status, to_status, note) values (oid, p_user, null, st, 'Order placed');
  return jsonb_build_object('order_id', oid, 'status', st, 'cash_kobo', cash, 'shishi_amount', shi);
end $$;

-- Customer cancel: only before payment is confirmed. Shishi comes back once (idempotent), stock is restored.
create or replace function public.verified_user_cancel(p_user bigint, p_order bigint) returns text
language plpgsql security definer set search_path = public as $$
declare o public.verified_orders;
begin
  select * into o from verified_orders where id = p_order and user_id = p_user for update;
  if not found then raise exception 'order_not_found'; end if;
  if o.status <> 'awaiting_payment' then raise exception 'invalid_transition'; end if;
  update verified_orders set status = 'cancelled', updated_at = now() where id = o.id;
  update verified_products set stock = stock + 1, updated_at = now() where id = o.product_id;
  if o.shishi_amount > 0 then
    perform shishi_post(o.user_id, 'adjustment', o.shishi_amount, 0, 'admin', null, 'verified_refund', o.id::text,
                        'order:refund:' || o.id, null, null, null, 'Order ' || o.id || ' cancelled by customer');
  end if;
  insert into verified_order_events (order_id, actor_id, from_status, to_status, note) values (o.id, p_user, o.status, 'cancelled', 'Cancelled by customer');
  return 'cancelled';
end $$;

-- Staff status changes: a fixed transition table, audited. Cancel/refund returns the Shishi once; the naira refund is
-- handled outside the app and noted in the reason. Cancel restocks; refund does not (goods may not come back).
create or replace function public.verified_set_status(p_actor bigint, p_order bigint, p_to text, p_note text default null)
returns text language plpgsql security definer set search_path = public as $$
declare o public.verified_orders;
begin
  select * into o from verified_orders where id = p_order for update;
  if not found then raise exception 'order_not_found'; end if;
  if not ((o.status, p_to) in (
      ('awaiting_payment','paid'), ('awaiting_payment','cancelled'),
      ('paid','processing'), ('paid','cancelled'),
      ('processing','shipped'), ('processing','cancelled'),
      ('shipped','delivered'), ('shipped','disputed'),
      ('delivered','disputed'), ('disputed','delivered'), ('disputed','refunded'))) then
    raise exception 'invalid_transition';
  end if;
  if p_to in ('cancelled','refunded') and coalesce(trim(p_note), '') = '' then raise exception 'reason_required'; end if;

  update verified_orders set status = p_to, updated_at = now(),
    payment_confirmed_at = case when p_to = 'paid' then now() else payment_confirmed_at end,
    payment_confirmed_by = case when p_to = 'paid' then p_actor else payment_confirmed_by end
   where id = o.id;
  if p_to = 'cancelled' then
    update verified_products set stock = stock + 1, updated_at = now() where id = o.product_id;
  end if;
  if p_to in ('cancelled','refunded') and o.shishi_amount > 0 then
    perform shishi_post(o.user_id, 'adjustment', o.shishi_amount, 0, 'admin', null, 'verified_refund', o.id::text,
                        'order:refund:' || o.id, null, null, p_actor, 'Order ' || o.id || ' ' || p_to);
  end if;
  insert into verified_order_events (order_id, actor_id, from_status, to_status, note) values (o.id, p_actor, o.status, p_to, p_note);
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'verified.order.' || p_to, 'verified_order', o.id,
          jsonb_build_object('from', o.status, 'to', p_to, 'note', p_note, 'cash_kobo', o.cash_kobo, 'shishi', o.shishi_amount));
  return p_to;
end $$;

do $$ declare t text; begin
  foreach t in array array['verified_vendors','verified_products','verified_redemption_options','verified_orders','verified_order_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname like 'verified\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
