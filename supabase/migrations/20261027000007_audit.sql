-- 0007 Audit log: append-only record of changes to important tables.

create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid references public.organizations (id), -- null for platform-level events
  actor_id uuid default auth.uid(),
  action text not null, -- insert | update | delete | domain events like 'order.void'
  entity text not null,
  entity_id uuid,
  old_data jsonb,
  new_data jsonb,
  created_at timestamptz not null default now()
);
create index audit_log_org_created_idx on public.audit_log (org_id, created_at desc);
create index audit_log_entity_idx on public.audit_log (entity, entity_id);

create trigger prevent_update before update on public.audit_log
  for each row execute function private.prevent_update();
create trigger prevent_delete before delete on public.audit_log
  for each row execute function private.prevent_delete();

create function private.audit_row_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_org_id uuid;
begin
  if tg_op = 'UPDATE' and v_old = v_new then
    return null;
  end if;

  v_org_id := case
    when tg_table_name = 'organizations' then (v_row ->> 'id')::uuid
    else (v_row ->> 'org_id')::uuid
  end;

  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
  values (v_org_id, auth.uid(), lower(tg_op), tg_table_name, (v_row ->> 'id')::uuid, v_old, v_new);

  return null;
end;
$$;

-- Full change history for configuration-like tables.
do $$
declare
  t text;
begin
  foreach t in array array[
    'organizations', 'org_members', 'stores', 'registers', 'products', 'product_variants',
    'returns', 'shifts', 'subscriptions'
  ] loop
    execute format(
      'create trigger audit_row_change after insert or update or delete on public.%I
         for each row execute function private.audit_row_change()', t);
  end loop;

  -- High-volume sales rows: the row itself is the record; audit only later changes.
  foreach t in array array['orders', 'payments'] loop
    execute format(
      'create trigger audit_row_change after update on public.%I
         for each row execute function private.audit_row_change()', t);
  end loop;
end;
$$;

-- plans have no org; log as platform events.
create trigger audit_row_change after insert or update or delete on public.plans
  for each row execute function private.audit_row_change();
