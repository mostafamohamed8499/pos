-- 0029 Hardware: per-register printer settings (thermal printer over WebUSB, cash drawer).
-- The till reads them from pos_sync_pull (v5); owners and managers of the branch write them through
-- set_register_print_settings. The USB device itself is chosen in the till's browser, never stored here.

-- Every key is optional ('{}' = defaults: 80 mm, cut, 1 copy, drawer on pin 2 with a 100 ms pulse).
-- Unknown keys are refused so the till never has to guess.
create function private.valid_print_settings(p jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    return false;
  end if;
  for k in select jsonb_object_keys(p) loop
    if k not in ('paper_width', 'auto_cut', 'copies', 'drawer_enabled', 'drawer_pin', 'drawer_pulse_ms',
                 'show_logo', 'logo', 'footer') then
      return false;
    end if;
  end loop;
  if p ? 'paper_width' and (jsonb_typeof(p -> 'paper_width') <> 'number' or (p ->> 'paper_width') not in ('58', '80')) then
    return false;
  end if;
  if p ? 'auto_cut' and jsonb_typeof(p -> 'auto_cut') <> 'boolean' then return false; end if;
  if p ? 'drawer_enabled' and jsonb_typeof(p -> 'drawer_enabled') <> 'boolean' then return false; end if;
  if p ? 'show_logo' and jsonb_typeof(p -> 'show_logo') <> 'boolean' then return false; end if;
  if p ? 'copies' and (jsonb_typeof(p -> 'copies') <> 'number' or (p ->> 'copies') not in ('1', '2', '3')) then
    return false;
  end if;
  if p ? 'drawer_pin' and (jsonb_typeof(p -> 'drawer_pin') <> 'number' or (p ->> 'drawer_pin') not in ('2', '5')) then
    return false;
  end if;
  if p ? 'drawer_pulse_ms' and (jsonb_typeof(p -> 'drawer_pulse_ms') <> 'number'
      or (p ->> 'drawer_pulse_ms') !~ '^[0-9]{2,3}$' or (p ->> 'drawer_pulse_ms')::integer not between 50 and 500) then
    return false;
  end if;
  -- The logo is a small 1-bit PNG made in the browser; it travels with the settings so it prints offline.
  if p ? 'logo' and (jsonb_typeof(p -> 'logo') <> 'string' or char_length(p ->> 'logo') > 44000
      or (p ->> 'logo') !~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$') then
    return false;
  end if;
  if p ? 'footer' and (jsonb_typeof(p -> 'footer') <> 'string' or char_length(p ->> 'footer') > 300) then
    return false;
  end if;
  return true;
end;
$$;

alter table public.registers
  add column print_settings jsonb not null default '{}'
  constraint registers_print_settings_valid check (private.valid_print_settings(print_settings));

-- Owners: every branch; managers: their branches. Cashiers, devices and other orgs are refused.
create function public.set_register_print_settings(p_register_id uuid, p_settings jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_store uuid;
  v_settings jsonb := jsonb_strip_nulls(p_settings);
begin
  select r.store_id into v_store from public.registers r where r.id = p_register_id;
  if v_store is null or not exists (select 1 from private.user_store_ids('{owner,manager}') s where s = v_store) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if not private.valid_print_settings(v_settings) then
    raise exception 'Invalid printer settings' using errcode = '22023', hint = 'invalid_print_settings';
  end if;
  update public.registers set print_settings = v_settings where id = p_register_id;
end;
$$;

-- ===========================================================================
-- pos_sync_pull v5: v4 + the register's printer settings. The logo (up to ~44 KB) is not sent with
-- every pull: the till gets its md5 and reads the logo from its register row only when that changes.
-- ===========================================================================
alter function public.pos_sync_pull(uuid, text, text, jsonb, integer) set schema private;
alter function private.pos_sync_pull(uuid, text, text, jsonb, integer) rename to pos_sync_pull_v4;

create function public.pos_sync_pull(p_register_id uuid, p_since text, p_upper text, p_after jsonb,
                                     p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- v4 (through v2) checks the caller's access to the register before anything is read.
  v_result jsonb := private.pos_sync_pull_v4(p_register_id, p_since, p_upper, p_after, p_limit);
begin
  return jsonb_set(v_result, '{register,print_settings}',
    coalesce((select (r.print_settings - 'logo') || jsonb_build_object('logo_md5', md5(r.print_settings ->> 'logo'))
              from public.registers r where r.id = p_register_id), '{}'::jsonb));
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function private.pos_sync_pull_v4(uuid, text, text, jsonb, integer) from public, anon, authenticated, service_role;
revoke all on function private.valid_print_settings(jsonb) from public, anon;
-- The check constraint runs as the writer.
grant execute on function private.valid_print_settings(jsonb) to authenticated, service_role;
revoke all on function public.set_register_print_settings(uuid, jsonb) from public, anon;
grant execute on function public.set_register_print_settings(uuid, jsonb) to authenticated;
revoke all on function public.pos_sync_pull(uuid, text, text, jsonb, integer) from public, anon;
grant execute on function public.pos_sync_pull(uuid, text, text, jsonb, integer) to authenticated;
