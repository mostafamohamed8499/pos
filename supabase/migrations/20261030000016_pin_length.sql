-- 0016 PINs are 6 digits for every member (they wrap keys a till can be asked to guess).
-- A bcrypt hash doesn't reveal a PIN's length, so every PIN set before this has pin_length null
-- and must be set again (the app sends the member to /change-pin on their next sign-in).
-- Old PINs keep working meanwhile (approvals, till unlock), so nobody is locked out mid-shift.

alter table public.member_pins
  add column pin_length smallint check (pin_length = 6);

grant select (pin_length) on public.member_pins to authenticated;

create or replace function public.set_my_pin(p_org_id uuid, p_pin text, p_secret text, p_wrapped jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_secret bytea;
  v_key_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_member from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active';
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  -- Exactly 6 digits, not one digit repeated, not a run up or down.
  if p_pin is null or p_pin !~ '^[0-9]{6}$'
     or p_pin ~ '^(.)\1+$'
     or position(p_pin in '0123456789') > 0
     or position(p_pin in '9876543210') > 0 then
    raise exception 'PIN too weak' using errcode = '22023', hint = 'weak_pin';
  end if;
  begin
    v_secret := decode(p_secret, 'base64');
  exception when others then
    v_secret := null;
  end;
  if v_secret is null or length(v_secret) <> 32
     or jsonb_typeof(p_wrapped) is distinct from 'object'
     or jsonb_typeof(p_wrapped -> 'salt') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iv') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'ct') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iter') is distinct from 'number'
     or length(p_wrapped::text) > 1000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  insert into public.member_pins (member_id, org_id, pin_hash, pin_length)
  values (v_member.id, p_org_id, extensions.crypt(p_pin, extensions.gen_salt('bf', 8)), 6)
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash, pin_length = 6, failed_attempts = 0, locked_until = null;

  update private.member_keys set revoked_at = now() where member_id = v_member.id and revoked_at is null;
  insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped)
  values (p_org_id, v_member.id, v_member.user_id, v_member.role, v_secret,
          jsonb_build_object('salt', p_wrapped ->> 'salt', 'iv', p_wrapped ->> 'iv', 'ct', p_wrapped ->> 'ct',
                             'iter', (p_wrapped ->> 'iter')::integer))
  returning key_id into v_key_id;
  return v_key_id;
end;
$$;

revoke all on function public.set_my_pin(uuid, text, text, jsonb) from public, anon;
grant execute on function public.set_my_pin(uuid, text, text, jsonb) to authenticated;
