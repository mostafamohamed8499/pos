-- 0030 Forgot PIN (lock screen): an owner or manager with an email login sets a new PIN after
-- re-entering their account password. The proof is in the session itself: this function only
-- accepts a token from a password sign-in made in the last 5 minutes (amr), so a device session or
-- an old session can't use it. Cashiers and PIN-only staff are reset by a manager (reset_staff_pin);
-- they are refused here.
-- (set_my_pin still lets a signed-in web session replace its own PIN without proof: an older path.)

-- Every try is counted before the password is checked, so the till can't be used to guess passwords.
create table private.forgot_pin_attempts (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organizations (id) on delete cascade,
  caller_id uuid not null,
  member_id uuid not null,
  created_at timestamptz not null default now()
);
create index forgot_pin_attempts_caller_idx on private.forgot_pin_attempts (caller_id, created_at);
create index forgot_pin_attempts_member_idx on private.forgot_pin_attempts (member_id, created_at);
revoke all on private.forgot_pin_attempts from public, anon, authenticated;

-- Called by the till's own session before any password is tried. The person picked must be an
-- owner or manager of this org with an email login, and p_email (asked when they aren't the one
-- signed in) must be that person's address: the password of any other account is never tested.
-- At most 5 tries per caller in 15 minutes and 10 per person in an hour.
create function public.forgot_pin_precheck(p_org_id uuid, p_member_id uuid, p_email text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_email text;
begin
  if auth.uid() is null or not exists (select 1 from public.org_members m
      where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  delete from private.forgot_pin_attempts where created_at < now() - interval '1 day';
  if (select count(*) from private.forgot_pin_attempts a
      where a.caller_id = auth.uid() and a.created_at > now() - interval '15 minutes') >= 5
     or (select count(*) from private.forgot_pin_attempts a
         where a.member_id = p_member_id and a.created_at > now() - interval '1 hour') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;
  insert into private.forgot_pin_attempts (org_id, caller_id, member_id) values (p_org_id, auth.uid(), p_member_id);

  select * into v_target from public.org_members m
  where m.id = p_member_id and m.org_id = p_org_id and m.status = 'active' and m.kind = 'person';
  if not found or v_target.role not in ('owner', 'manager') or v_target.login <> 'email' then
    return jsonb_build_object('ok', false, 'reason', 'ask_manager');
  end if;
  if v_target.user_id = auth.uid() then
    return jsonb_build_object('ok', true);
  end if;
  select u.email into v_email from auth.users u where u.id = v_target.user_id;
  -- Same answer as a wrong password: the till never learns whose address it is.
  if p_email is null or lower(btrim(p_email)) is distinct from lower(v_email) then
    return jsonb_build_object('ok', false, 'reason', 'wrong_password');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- p_context: where it was done (the till's session user and register), kept in the audit row.
create function public.reset_my_pin_with_password(p_org_id uuid, p_member_id uuid, p_pin text, p_secret text, p_wrapped jsonb,
                                                  p_context jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_key_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_member from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active' and m.kind = 'person';
  -- p_member_id: who was picked on the lock screen. A password of another account resets nothing.
  if not found or v_member.id is distinct from p_member_id then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_this_person';
  end if;
  if v_member.role not in ('owner', 'manager') or v_member.login <> 'email' then
    raise exception 'Ask a manager' using errcode = '42501', hint = 'ask_manager';
  end if;
  if not exists (select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]')) a
                 where a ->> 'method' = 'password'
                   and (a ->> 'timestamp')::numeric >= extract(epoch from now()) - 300) then
    raise exception 'Enter your password again' using errcode = '42501', hint = 'reauth_required';
  end if;
  -- Hashes the PIN, clears the lockout, revokes every key of the member (till keys included).
  v_key_id := private.store_member_pin(v_member, p_pin, p_secret, p_wrapped, false);
  perform private.staff_audit(v_member.org_id, 'pin.reset_by_password', 'member_pins', v_member.id, null,
                              jsonb_build_object('role', v_member.role, 'via', p_context));
  delete from private.forgot_pin_attempts where member_id = v_member.id;
  return v_key_id;
end;
$$;

revoke all on function public.reset_my_pin_with_password(uuid, uuid, text, text, jsonb, jsonb) from public, anon;
grant execute on function public.reset_my_pin_with_password(uuid, uuid, text, text, jsonb, jsonb) to authenticated;
revoke all on function public.forgot_pin_precheck(uuid, uuid, text) from public, anon;
grant execute on function public.forgot_pin_precheck(uuid, uuid, text) to authenticated;
