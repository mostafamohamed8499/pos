-- 0030 Forgot PIN (lock screen): an owner or manager with an email login sets a new PIN after
-- re-entering their account password. The proof is in the session itself: the caller's token must
-- come from a password sign-in made in the last 5 minutes (amr), so a till left signed in, or a
-- device session, can never reset anyone's PIN. Cashiers and PIN-only staff are reset by a manager
-- (reset_staff_pin); they are refused here.

create function public.reset_my_pin_with_password(p_org_id uuid, p_member_id uuid, p_pin text, p_secret text, p_wrapped jsonb)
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
                              jsonb_build_object('role', v_member.role));
  return v_key_id;
end;
$$;

revoke all on function public.reset_my_pin_with_password(uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.reset_my_pin_with_password(uuid, uuid, text, text, jsonb) to authenticated;
