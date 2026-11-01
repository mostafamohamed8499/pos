-- 0022 Owner protection and invitations without early accounts.
-- 1. Another owner is demoted or deactivated only with the acting owner's PIN, never the org's
--    primary (founding) owner (that changes only by an ownership transfer), and never the last owner.
--    The affected owner is told by email (queued in private.email_outbox, sent by the server).
-- 2. Invitations create no auth account when sent: the app emails the link itself, with a second
--    secret (`verify`) that only travels by email. A new account is made on accept, from that link.

-- ===========================================================================
-- Primary owner
-- ===========================================================================
alter table public.organizations add column primary_owner_member_id uuid;
alter table public.organizations add constraint organizations_primary_owner_fk
  foreign key (primary_owner_member_id, id) references public.org_members (id, org_id) deferrable initially deferred;

update public.organizations o set primary_owner_member_id = (
  select m.id from public.org_members m
  where m.org_id = o.id and m.role = 'owner' and m.status = 'active'
  order by (m.user_id = o.created_by) desc, m.created_at
  limit 1);

-- The first owner of an organization is its primary owner (create_organization, seed, fixtures).
create function private.set_primary_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role = 'owner' then
    update public.organizations set primary_owner_member_id = new.id
    where id = new.org_id and primary_owner_member_id is null;
  end if;
  return null;
end;
$$;
create trigger set_primary_owner after insert on public.org_members
  for each row execute function private.set_primary_owner();

-- The primary owner keeps the role and access until they transfer ownership (every path, even SQL).
create function private.protect_primary_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role = 'owner' and (new.role <> 'owner' or new.status <> 'active')
     and exists (select 1 from public.organizations o where o.id = old.org_id and o.primary_owner_member_id = old.id) then
    raise exception 'The primary owner changes only by an ownership transfer' using errcode = '42501', hint = 'primary_owner';
  end if;
  return new;
end;
$$;
create trigger protect_primary_owner before update on public.org_members
  for each row execute function private.protect_primary_owner();

-- Owners may update their organization's settings directly, but never who the primary owner is.
create function private.guard_primary_owner_column()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' and new.primary_owner_member_id is distinct from old.primary_owner_member_id then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return new;
end;
$$;
create trigger guard_primary_owner_column before update on public.organizations
  for each row execute function private.guard_primary_owner_column();

-- ===========================================================================
-- Email outbox (written with the change it reports, sent by the server with the service role)
-- ===========================================================================
create table private.email_outbox (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  to_user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('owner_demoted', 'owner_deactivated', 'owner_added')),
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  attempts integer not null default 0,
  last_error text,
  sent_at timestamptz,
  -- A claimed email isn't claimed again for 5 minutes (two servers never both send it).
  claimed_until timestamptz
);
create index email_outbox_pending_idx on private.email_outbox (created_at) where sent_at is null;
revoke all on private.email_outbox from public, anon, authenticated;

-- Server only: up to p_limit unsent emails (5 tries each), with the address and the org's name.
create function public.claim_pending_emails(p_limit integer default 20)
returns table (id uuid, to_email text, kind text, data jsonb, org_name text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with picked as (
    select e.id from private.email_outbox e
    where e.sent_at is null and e.attempts < 5 and (e.claimed_until is null or e.claimed_until < now())
    order by e.created_at
    limit least(greatest(coalesce(p_limit, 20), 1), 100)
    for update skip locked
  ), bumped as (
    update private.email_outbox e set attempts = e.attempts + 1, claimed_until = now() + interval '5 minutes'
    from picked where e.id = picked.id
    returning e.*
  )
  select b.id, u.email::text, b.kind, b.data, o.name
  from bumped b join auth.users u on u.id = b.to_user_id join public.organizations o on o.id = b.org_id;
end;
$$;

create function public.mark_email_sent(p_id uuid, p_error text default null)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.email_outbox
  set sent_at = case when p_error is null then now() end, last_error = left(p_error, 500),
      claimed_until = case when p_error is null then claimed_until end
  where id = p_id;
$$;

-- ===========================================================================
-- Owner changes
-- ===========================================================================
-- The acting owner's PIN for a change to who holds owner rights (checked with the approval throttle).
-- Refusals are audited against p_entity_id. {ok} or {ok: false, reason}.
create function private.owner_pin_check(p_actor public.org_members, p_pin text, p_action text, p_entity text,
                                        p_entity_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_store_id uuid;
  v_check jsonb;
  v_reason text;
begin
  if p_actor.role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if nullif(p_pin, '') is null then
    v_reason := 'pin_required';
  else
    select s.id into v_store_id from public.stores s where s.org_id = p_actor.org_id and s.is_active
    order by s.created_at limit 1;
    if v_store_id is null then
      v_reason := 'not_allowed';
    else
      v_check := private.check_approver_pin(v_store_id, p_actor.id, p_pin);
      if not (v_check ->> 'ok')::boolean then
        v_reason := coalesce(v_check ->> 'reason', 'wrong_pin');
      end if;
    end if;
  end if;
  if v_reason is not null then
    perform private.staff_audit(p_actor.org_id, 'owner.change_refused', p_entity, p_entity_id, null,
      jsonb_build_object('action', p_action, 'reason', v_reason));
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Before demoting or deactivating another owner: not the primary owner, and the acting owner's PIN
-- (checked with the approval throttle; wrong attempts are kept, so this returns instead of raising).
-- Every refusal is audited. {ok} or {ok: false, reason}.
create function private.owner_change_check(p_actor public.org_members, p_target public.org_members, p_pin text,
                                           p_action text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_actor.role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if exists (select 1 from public.organizations o where o.id = p_target.org_id and o.primary_owner_member_id = p_target.id) then
    perform private.staff_audit(p_target.org_id, 'owner.change_refused', 'org_members', p_target.id, null,
      jsonb_build_object('action', p_action, 'reason', 'primary_owner'));
    return jsonb_build_object('ok', false, 'reason', 'primary_owner');
  end if;
  return private.owner_pin_check(p_actor, p_pin, p_action, 'org_members', p_target.id);
end;
$$;

-- After the change: audit it and queue the email to the owner it affected.
create function private.owner_changed(p_actor public.org_members, p_target public.org_members, p_action text,
                                      p_new_role public.org_role)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_primary uuid;
begin
  perform private.staff_audit(p_target.org_id, p_action, 'org_members', p_target.id,
    jsonb_build_object('role', p_target.role, 'status', p_target.status),
    jsonb_build_object('role', coalesce(p_new_role, p_target.role), 'status',
                       case p_action when 'owner.deactivate' then 'disabled' when 'owner.reactivate' then 'active'
                                     else p_target.status::text end,
                       'by_member_id', p_actor.id));
  if p_action = 'owner.reactivate' then
    -- Owner rights granted: the primary owner is told (unless they did it).
    select m.user_id into v_primary from public.organizations o join public.org_members m on m.id = o.primary_owner_member_id
    where o.id = p_target.org_id and m.id <> p_actor.id;
    if v_primary is not null then
      insert into private.email_outbox (org_id, to_user_id, kind, data)
      values (p_target.org_id, v_primary, 'owner_added',
              jsonb_build_object('actor_name', (select nullif(btrim(p.full_name), '') from public.profiles p where p.id = p_actor.user_id),
                                 'owner_name', (select nullif(btrim(p.full_name), '') from public.profiles p where p.id = p_target.user_id),
                                 'at', now()));
    end if;
    return;
  end if;
  insert into private.email_outbox (org_id, to_user_id, kind, data)
  values (p_target.org_id, p_target.user_id,
          case when p_action = 'owner.deactivate' then 'owner_deactivated' else 'owner_demoted' end,
          jsonb_build_object('actor_name', (select nullif(btrim(p.full_name), '') from public.profiles p where p.id = p_actor.user_id),
                             'new_role', p_new_role, 'at', now()));
end;
$$;

drop function public.update_staff(uuid, text, text, public.org_role, uuid[]);
drop function public.set_staff_status(uuid, boolean);
drop function public.create_invitation(uuid, text, public.org_role, uuid[]);
drop function public.resend_invitation(uuid);
drop function public.accept_invitation(text);
drop function public.transfer_ownership(uuid, uuid, text, text);
drop function public.staff_list(uuid);

-- Staff edits: as in 0021, plus the owner rules (both now return {ok} or {ok: false, reason}).
create function public.update_staff(p_member_id uuid, p_name text, p_phone text, p_role public.org_role,
                                    p_store_ids uuid[], p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_actor public.org_members%rowtype;
  v_old_stores uuid[];
  v_stores uuid[];
  v_old_profile jsonb;
  v_check jsonb;
begin
  select * into v_target from public.org_members m where m.id = p_member_id for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_actor := private.staff_actor(v_target.org_id);
  v_old_stores := private.member_store_ids(v_target.id);
  v_stores := case when p_role = 'owner' then '{}' else private.valid_store_ids(v_target.org_id, p_store_ids) end;
  if v_target.kind <> 'person' or v_target.id = v_actor.id or p_role is null
     or (p_role = 'owner' and v_target.role <> 'owner')
     or (p_role <> 'owner' and cardinality(v_stores) = 0)
     or not private.can_manage(v_actor, v_target.role, v_old_stores)
     or not private.can_manage(v_actor, p_role, v_stores) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_target.login = 'pin' and (p_name is null or char_length(btrim(p_name)) not between 2 and 100
     or (nullif(btrim(p_phone), '') is not null and btrim(p_phone) !~ '^\+?[0-9]{6,15}$')) then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  -- Demoting another owner: their PIN-confirmed owner rules (never the primary owner).
  if v_target.role = 'owner' and p_role <> 'owner' then
    v_check := private.owner_change_check(v_actor, v_target, p_pin, 'demote');
    if not (v_check ->> 'ok')::boolean then
      return v_check;
    end if;
  end if;

  select case when v_target.login = 'pin' then jsonb_build_object('name', p.full_name, 'phone', p.phone) else '{}' end
    into v_old_profile from public.profiles p where p.id = v_target.user_id;
  if p_role <> v_target.role then
    update public.org_members set role = p_role where id = v_target.id;
    -- Their keys were revoked with the role: the next till they open asks for a new PIN (current one checked).
    update public.member_pins set must_change = true where member_id = v_target.id;
  end if;
  perform private.replace_member_stores(v_target, v_stores);
  if v_target.login = 'pin' then
    update public.profiles set full_name = btrim(p_name), phone = nullif(btrim(p_phone), '') where id = v_target.user_id;
  end if;
  perform private.staff_audit(v_target.org_id, 'member.update', 'org_members', v_target.id,
    jsonb_build_object('role', v_target.role, 'store_ids', to_jsonb(v_old_stores)) || v_old_profile,
    jsonb_build_object('role', p_role, 'store_ids', to_jsonb(v_stores))
      || case when v_target.login = 'pin'
              then jsonb_build_object('name', btrim(p_name), 'phone', nullif(btrim(p_phone), '')) else '{}' end);
  if v_target.role = 'owner' and p_role <> 'owner' then
    perform private.owner_changed(v_actor, v_target, 'owner.demote', p_role);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.set_staff_status(p_member_id uuid, p_active boolean, p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_actor public.org_members%rowtype;
  v_check jsonb;
begin
  select * into v_target from public.org_members m where m.id = p_member_id for update;
  if not found or p_active is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_actor := private.staff_actor(v_target.org_id);
  if v_target.kind <> 'person' or v_target.id = v_actor.id
     or not private.can_manage(v_actor, v_target.role, private.member_store_ids(v_target.id)) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if (v_target.status = 'active') = p_active then
    return jsonb_build_object('ok', true);
  end if;
  -- Deactivating another owner: PIN-confirmed, never the primary owner (the last owner trigger stays).
  if v_target.role = 'owner' and not p_active then
    v_check := private.owner_change_check(v_actor, v_target, p_pin, 'deactivate');
    if not (v_check ->> 'ok')::boolean then
      return v_check;
    end if;
  end if;
  -- Giving owner rights back is a change to who holds them as well: the same PIN.
  if v_target.role = 'owner' and p_active then
    v_check := private.owner_pin_check(v_actor, p_pin, 'reactivate', 'org_members', v_target.id);
    if not (v_check ->> 'ok')::boolean then
      return v_check;
    end if;
  end if;
  update public.org_members
  set status = case when p_active then 'active' else 'disabled' end::public.member_status,
      deactivated_at = case when p_active then null else now() end,
      deactivated_by = case when p_active then null else auth.uid() end
  where id = v_target.id;
  -- Keys were revoked with the status: a returning member sets a new PIN at their next till (current one checked).
  if p_active then
    update public.member_pins set must_change = true where member_id = v_target.id;
  end if;
  perform private.staff_audit(v_target.org_id, case when p_active then 'member.reactivate' else 'member.deactivate' end,
    'org_members', v_target.id, jsonb_build_object('status', v_target.status),
    jsonb_build_object('status', case when p_active then 'active' else 'disabled' end));
  if v_target.role = 'owner' then
    perform private.owner_changed(v_actor, v_target, case when p_active then 'owner.reactivate' else 'owner.deactivate' end, null);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Ownership transfer: as in 0021; the primary owner's transfer moves primacy.
create function public.transfer_ownership(p_org_id uuid, p_member_id uuid, p_confirm_name text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_target public.org_members%rowtype;
  v_store_id uuid;
  v_check jsonb;
begin
  if v_actor.role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if btrim(coalesce(p_confirm_name, '')) <> (select o.name from public.organizations o where o.id = p_org_id) then
    return jsonb_build_object('ok', false, 'reason', 'confirm_mismatch');
  end if;
  select * into v_target from public.org_members m
  where m.id = p_member_id and m.org_id = p_org_id and m.status = 'active' and m.kind = 'person'
    and m.login = 'email' and m.role = 'manager'
  for update;
  if not found or v_target.id = v_actor.id then
    raise exception 'Not allowed' using errcode = '42501', hint = 'invalid_target';
  end if;
  select s.id into v_store_id from public.stores s where s.org_id = p_org_id and s.is_active order by s.created_at limit 1;
  if v_store_id is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_check := private.check_approver_pin(v_store_id, v_actor.id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;

  update public.org_members set role = 'owner' where id = v_target.id;
  perform private.replace_member_stores(v_target, '{}');
  -- The primary owner hands that over too (anyone else's transfer leaves it where it is).
  update public.organizations set primary_owner_member_id = v_target.id
  where id = p_org_id and primary_owner_member_id = v_actor.id;
  update public.org_members set role = 'manager' where id = v_actor.id;
  perform private.replace_member_stores(v_actor,
    (select coalesce(array_agg(s.id), '{}') from public.stores s where s.org_id = p_org_id and s.is_active));
  perform private.staff_audit(p_org_id, 'org.ownership_transfer', 'org_members', v_target.id,
    jsonb_build_object('owner_member_id', v_actor.id), jsonb_build_object('owner_member_id', v_target.id));
  return jsonb_build_object('ok', true);
end;
$$;

-- Staff list: as in 0021, plus is_primary.
create function public.staff_list(p_org_id uuid)
returns table (member_id uuid, user_id uuid, name text, phone text, email text, role public.org_role, login text,
               status public.member_status, store_ids uuid[], has_pin boolean, must_change boolean,
               deactivated_at timestamptz, created_at timestamptz, is_primary boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_mine uuid[] := private.member_store_ids(v_actor.id);
begin
  return query
  select m.id, m.user_id, nullif(btrim(p.full_name), ''), p.phone,
         case when m.login = 'email' then u.email::text end, m.role, m.login, m.status,
         private.member_store_ids(m.id), mp.member_id is not null, coalesce(mp.must_change, false),
         m.deactivated_at, m.created_at,
         m.id = (select o.primary_owner_member_id from public.organizations o where o.id = m.org_id)
  from public.org_members m
  join public.profiles p on p.id = m.user_id
  join auth.users u on u.id = m.user_id
  left join public.member_pins mp on mp.member_id = m.id
  where m.org_id = p_org_id and m.kind = 'person'
    and (v_actor.role = 'owner' or m.role = 'owner' or m.id = v_actor.id or private.member_store_ids(m.id) && v_mine)
  order by m.status, m.role, p.full_name;
end;
$$;

-- ===========================================================================
-- Invitations without early accounts
-- ===========================================================================
-- verify: a second secret in the emailed link only (the owner's copied link doesn't carry it), so
-- opening the emailed link proves the mailbox; a new account is made from it on accept.
alter table public.invitations add column verify_hash bytea;

-- create/resend: as in 0021, plus the verify secret (returned to the server, which emails it).
create function public.create_invitation(p_org_id uuid, p_email text, p_role public.org_role, p_store_ids uuid[],
                                         p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_email text := lower(btrim(p_email));
  v_stores uuid[];
  v_token text := private.random_token(32);
  v_verify text := private.random_token(32);
  v_max integer;
  v_row public.invitations%rowtype;
  v_check jsonb;
begin
  if v_actor.role <> 'owner' or p_role is null or p_role not in ('owner', 'manager') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  -- Invitations send mail from the platform: at most 30 a day per organization.
  if (select count(*) from public.audit_log a where a.org_id = p_org_id and a.action in ('invitation.create', 'invitation.resend')
      and a.created_at > now() - interval '1 day') >= 30 then
    raise exception 'Too many invitations' using errcode = 'P0001', hint = 'too_many_invitations';
  end if;
  -- Inviting an owner: the acting owner's PIN, like every change to who holds owner rights.
  if p_role = 'owner' then
    v_check := private.owner_pin_check(v_actor, p_pin, 'invite_owner', 'organizations', p_org_id);
    if not (v_check ->> 'ok')::boolean then
      return v_check;
    end if;
  end if;
  if v_email is null or char_length(v_email) > 254 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_email';
  end if;
  v_stores := case when p_role = 'owner' then '{}' else private.valid_store_ids(p_org_id, p_store_ids) end;
  if p_role = 'manager' and cardinality(v_stores) = 0 then
    raise exception 'Invalid branches' using errcode = '22023', hint = 'invalid_stores';
  end if;
  if exists (select 1 from public.org_members m join auth.users u on u.id = m.user_id
             where m.org_id = p_org_id and m.status = 'active' and lower(u.email) = v_email) then
    raise exception 'Already a member' using errcode = '23505', hint = 'already_member';
  end if;
  if exists (select 1 from public.invitations i where i.org_id = p_org_id and i.email = v_email and i.status = 'pending') then
    raise exception 'Already invited' using errcode = '23505', hint = 'invitation_exists';
  end if;
  v_max := private.plan_limit(p_org_id, 'max_users');
  if v_max is not null then
    perform private.lock_plan(p_org_id);
    if private.staff_in_use(p_org_id) + (select count(*) from public.invitations i where i.org_id = p_org_id
                                         and i.status = 'pending' and i.expires_at > now()) >= v_max then
      raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_staff', detail = v_max::text;
    end if;
  end if;

  insert into public.invitations (org_id, email, role, token_hash, verify_hash, expires_at)
  values (p_org_id, v_email, p_role, extensions.digest(v_token, 'sha256'), extensions.digest(v_verify, 'sha256'),
          now() + interval '7 days')
  returning * into v_row;
  insert into public.invitation_stores (invitation_id, store_id, org_id)
  select v_row.id, x, p_org_id from unnest(v_stores) x;
  perform private.staff_audit(p_org_id, 'invitation.create', 'invitations', v_row.id, null,
    jsonb_build_object('email', v_email, 'role', p_role, 'store_ids', to_jsonb(v_stores)));
  return jsonb_build_object('ok', true, 'id', v_row.id, 'token', v_token, 'verify', v_verify, 'email', v_email, 'role', p_role,
                            'expires_at', v_row.expires_at,
                            'org_name', (select o.name from public.organizations o where o.id = p_org_id));
end;
$$;

create function public.resend_invitation(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
  v_token text := private.random_token(32);
  v_verify text := private.random_token(32);
begin
  select * into v_row from public.invitations i where i.id = p_id and i.status = 'pending' for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if (private.staff_actor(v_row.org_id)).role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_row.last_sent_at > now() - interval '1 minute' then
    raise exception 'Too soon' using errcode = 'P0001', hint = 'too_soon';
  end if;
  update public.invitations
  set token_hash = extensions.digest(v_token, 'sha256'), verify_hash = extensions.digest(v_verify, 'sha256'), expires_at = now() + interval '7 days',
      sent_count = sent_count + 1, last_sent_at = now()
  where id = p_id;
  perform private.staff_audit(v_row.org_id, 'invitation.resend', 'invitations', v_row.id, null, null);
  return jsonb_build_object('ok', true, 'id', v_row.id, 'token', v_token, 'verify', v_verify, 'email', v_row.email, 'role', v_row.role,
                            'expires_at', now() + interval '7 days',
                            'org_name', (select o.name from public.organizations o where o.id = v_row.org_id));
end;
$$;

-- The invitee (p_user_id) joins, or rejoins, with the invited role and branches; the invitation is used.
create function private.join_invitation(p_row public.invitations, p_user_id uuid)
returns public.org_members
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_stores uuid[];
begin
  select coalesce(array_agg(s.store_id), '{}') into v_stores
  from public.invitation_stores s join public.stores st on st.id = s.store_id and st.is_active
  where s.invitation_id = p_row.id;

  select * into v_member from public.org_members m where m.org_id = p_row.org_id and m.user_id = p_user_id for update;
  if found and v_member.status = 'active' then
    raise exception 'Already a member' using errcode = '23505', hint = 'already_member';
  elsif found then
    update public.org_members set role = p_row.role, status = 'active', deactivated_at = null, deactivated_by = null
    where id = v_member.id returning * into v_member;
    -- Their keys were revoked when they left: a new PIN at their next till, as for any reactivation.
    update public.member_pins set must_change = true where member_id = v_member.id;
  else
    insert into public.org_members (org_id, user_id, role, kind, login)
    values (p_row.org_id, p_user_id, p_row.role, 'person', 'email')
    returning * into v_member;
  end if;
  perform private.replace_member_stores(v_member, case when p_row.role = 'owner' then '{}'::uuid[] else v_stores end);
  update public.invitations set status = 'accepted', accepted_by = p_user_id, accepted_at = now() where id = p_row.id;
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (p_row.org_id, p_user_id, 'invitation.accept', 'invitations', p_row.id,
          jsonb_build_object('member_id', v_member.id, 'role', p_row.role, 'new_account', p_user_id is distinct from auth.uid()));
  return v_member;
end;
$$;

-- The pending invitation for a token, locked, or the reason it can't be used.
create function private.usable_invitation(p_token text)
returns public.invitations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
begin
  select * into v_row from public.invitations i
  where i.token_hash = extensions.digest(coalesce(p_token, ''), 'sha256') for update;
  if not found or v_row.status = 'revoked' then
    raise exception 'Invalid invitation' using errcode = '42501', hint = 'invitation_invalid';
  end if;
  if v_row.status = 'accepted' then
    raise exception 'Invitation used' using errcode = '42501', hint = 'invitation_used';
  end if;
  if v_row.expires_at <= now() then
    raise exception 'Invitation expired' using errcode = '42501', hint = 'invitation_expired';
  end if;
  return v_row;
end;
$$;

-- Signed in (existing account): the session must come from an email link, as in 0021.
create function public.accept_invitation(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
  v_email text;
  v_member public.org_members%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  v_row := private.usable_invitation(p_token);
  select lower(u.email) into v_email from auth.users u
  where u.id = auth.uid() and coalesce(u.raw_app_meta_data ->> 'kind', '') not in ('staff', 'device');
  if v_email is distinct from v_row.email then
    raise exception 'Wrong account' using errcode = '42501', hint = 'invitation_wrong_account';
  end if;
  -- Proof of the mailbox: this session came from an email link or code, not a password (an account
  -- someone pre-registered with the invitee's address has a password, never the mailbox).
  if not exists (select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]')) a
                 where a ->> 'method' in ('otp', 'magiclink', 'email/signup')) then
    raise exception 'Sign in from the invitation email' using errcode = '42501', hint = 'invitation_reauth';
  end if;
  v_member := private.join_invitation(v_row, auth.uid());
  return jsonb_build_object('org_id', v_row.org_id, 'member_id', v_member.id);
end;
$$;

-- Server only: what the invitation page shows to the holder of a link, signed in or not.
-- verified: the emailed link's second secret matches (proof of the mailbox).
create function public.invitation_lookup(p_token text, p_verify text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
begin
  select * into v_row from public.invitations i where i.token_hash = extensions.digest(coalesce(p_token, ''), 'sha256');
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;
  return jsonb_build_object(
    'status', case when v_row.status = 'pending' and v_row.expires_at <= now() then 'expired' else v_row.status end,
    'org_name', (select o.name from public.organizations o where o.id = v_row.org_id),
    'role', v_row.role, 'email', v_row.email,
    'has_account', exists (select 1 from auth.users u where lower(u.email) = v_row.email),
    'verified', nullif(p_verify, '') is not null and v_row.verify_hash = extensions.digest(p_verify, 'sha256'));
end;
$$;

-- Server only: a new emailed link for a pending invitation (the owner shared it by hand, or the
-- email got lost). The previous emailed link stops proving the mailbox. At most once a minute.
create function public.new_invitation_verification(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype := private.usable_invitation(p_token);
  v_verify text := private.random_token(32);
begin
  if v_row.last_sent_at > now() - interval '1 minute' then
    raise exception 'Too soon' using errcode = 'P0001', hint = 'too_soon';
  end if;
  -- Anyone holding the copied link can ask; the invitee gets at most 10 emails per invitation.
  if v_row.sent_count >= 10 then
    raise exception 'Too many emails' using errcode = 'P0001', hint = 'too_many_emails';
  end if;
  update public.invitations
  set verify_hash = extensions.digest(v_verify, 'sha256'), sent_count = sent_count + 1, last_sent_at = now()
  where id = v_row.id;
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (v_row.org_id, auth.uid(), 'invitation.verify_sent', 'invitations', v_row.id, null);
  return jsonb_build_object('email', v_row.email, 'verify', v_verify, 'role', v_row.role, 'expires_at', v_row.expires_at,
                            'org_name', (select o.name from public.organizations o where o.id = v_row.org_id));
end;
$$;

-- Server only: the invitee opened the emailed link (p_verify) and chose a password; the server just
-- made their account (p_user_id: the invited address, no organization, made minutes ago). They join.
create function public.accept_invitation_new_account(p_token text, p_verify text, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype := private.usable_invitation(p_token);
  v_member public.org_members%rowtype;
begin
  if nullif(p_verify, '') is null or v_row.verify_hash is distinct from extensions.digest(p_verify, 'sha256') then
    raise exception 'Open the link from the invitation email' using errcode = '42501', hint = 'invitation_reauth';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id and lower(u.email) = v_row.email
                 and u.created_at > now() - interval '10 minutes'
                 and coalesce(u.raw_app_meta_data ->> 'kind', '') not in ('staff', 'device'))
     or exists (select 1 from public.org_members m where m.user_id = p_user_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_member := private.join_invitation(v_row, p_user_id);
  return jsonb_build_object('org_id', v_row.org_id, 'member_id', v_member.id);
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.update_staff(uuid, text, text, public.org_role, uuid[], text) from public, anon;
revoke all on function public.set_staff_status(uuid, boolean, text) from public, anon;
revoke all on function public.create_invitation(uuid, text, public.org_role, uuid[], text) from public, anon;
revoke all on function public.resend_invitation(uuid) from public, anon;
revoke all on function public.accept_invitation(text) from public, anon;
revoke all on function public.transfer_ownership(uuid, uuid, text, text) from public, anon;
revoke all on function public.staff_list(uuid) from public, anon;
revoke all on function public.invitation_lookup(text, text) from public, anon, authenticated;
revoke all on function public.new_invitation_verification(text) from public, anon, authenticated;
revoke all on function public.accept_invitation_new_account(text, text, uuid) from public, anon, authenticated;
revoke all on function public.claim_pending_emails(integer) from public, anon, authenticated;
revoke all on function public.mark_email_sent(uuid, text) from public, anon, authenticated;

grant execute on function public.update_staff(uuid, text, text, public.org_role, uuid[], text) to authenticated;
grant execute on function public.set_staff_status(uuid, boolean, text) to authenticated;
grant execute on function public.create_invitation(uuid, text, public.org_role, uuid[], text) to authenticated;
grant execute on function public.resend_invitation(uuid) to authenticated;
grant execute on function public.accept_invitation(text) to authenticated;
grant execute on function public.transfer_ownership(uuid, uuid, text, text) to authenticated;
grant execute on function public.staff_list(uuid) to authenticated;
grant execute on function public.invitation_lookup(text, text) to service_role;
grant execute on function public.new_invitation_verification(text) to service_role;
grant execute on function public.accept_invitation_new_account(text, text, uuid) to service_role;
grant execute on function public.claim_pending_emails(integer) to service_role;
grant execute on function public.mark_email_sent(uuid, text) to service_role;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
revoke all on function private.pos_sync_pull_v2(uuid, text, text, jsonb, integer) from authenticated;
revoke all on function private.claim_register_v1(uuid, uuid, boolean) from authenticated;
revoke all on function private.enroll_till_key_v1(uuid, uuid, uuid, text, text, jsonb) from authenticated;
