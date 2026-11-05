-- Email retry job (launch checklist): failed emails in private.email_outbox are retried with backoff by the
-- 10-minute /api/email/cron (and the hourly billing cron), up to 8 tries (~2 days). What still fails is listed
-- for super admins (admin_failed_emails) and can be queued again (admin_retry_email, audited).

alter table private.email_outbox add column next_attempt_at timestamptz not null default now();
drop index private.email_outbox_pending_idx;
create index email_outbox_due_idx on private.email_outbox (next_attempt_at) where sent_at is null;

-- Wait after the n-th failed try: 5 min, 15 min, 1 h, 4 h, then 12 h.
create function private.email_retry_delay(p_attempts integer)
returns interval
language sql
immutable
set search_path = ''
as $$
  select case
    when p_attempts <= 1 then interval '5 minutes'
    when p_attempts = 2 then interval '15 minutes'
    when p_attempts = 3 then interval '1 hour'
    when p_attempts = 4 then interval '4 hours'
    else interval '12 hours'
  end;
$$;

create or replace function private.email_max_attempts()
returns integer
language sql
immutable
set search_path = ''
as $$ select 8 $$;

-- Server only: up to p_limit unsent emails that are due, with the address and the org's name.
create or replace function public.claim_pending_emails(p_limit integer default 20)
returns table (id uuid, to_email text, kind text, data jsonb, org_name text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with picked as (
    select e.id from private.email_outbox e
    where e.sent_at is null and e.attempts < private.email_max_attempts() and e.next_attempt_at <= now()
      and (e.claimed_until is null or e.claimed_until < now())
    order by e.next_attempt_at, e.created_at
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

-- Sent, or failed: the next try waits private.email_retry_delay(attempts so far).
create or replace function public.mark_email_sent(p_id uuid, p_error text default null)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.email_outbox
  set sent_at = case when p_error is null then now() end,
      last_error = left(p_error, 500),
      claimed_until = null,
      next_attempt_at = case when p_error is null then next_attempt_at
                             else now() + private.email_retry_delay(attempts) end
  where id = p_id and sent_at is null;
$$;

-- Super admin: emails not sent yet that have failed at least once (dead ones first).
create function public.admin_failed_emails()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', e.id, 'org_id', e.org_id, 'org_name', o.name, 'kind', e.kind, 'to_email', u.email,
      'attempts', e.attempts, 'last_error', e.last_error, 'created_at', e.created_at,
      'next_attempt_at', e.next_attempt_at, 'dead', e.attempts >= private.email_max_attempts())
      order by (e.attempts >= private.email_max_attempts()) desc, e.created_at desc)
    from (select * from private.email_outbox
          where sent_at is null and last_error is not null
          order by created_at desc limit 100) e
    join public.organizations o on o.id = e.org_id
    join auth.users u on u.id = e.to_user_id
  ), '[]'::jsonb);
end;
$$;

-- Super admin: queue an unsent email again now, with a fresh set of tries.
create function public.admin_retry_email(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v private.email_outbox%rowtype;
begin
  perform private.require_super_admin();
  update private.email_outbox
  set attempts = 0, next_attempt_at = now(), claimed_until = null
  where id = p_id and sent_at is null
  returning * into v;
  if v.id is null then
    raise exception 'Not found' using errcode = 'P0001', hint = 'not_found';
  end if;
  perform private.platform_audit(v.org_id, 'platform.email_retry', 'email_outbox', v.id, null,
    jsonb_build_object('kind', v.kind, 'last_error', v.last_error));
end;
$$;

revoke all on function private.email_retry_delay(integer) from public, anon, authenticated;
revoke all on function private.email_max_attempts() from public, anon, authenticated;
revoke all on function public.claim_pending_emails(integer) from public, anon, authenticated;
revoke all on function public.mark_email_sent(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_pending_emails(integer) to service_role;
grant execute on function public.mark_email_sent(uuid, text) to service_role;
revoke all on function public.admin_failed_emails() from public, anon;
revoke all on function public.admin_retry_email(uuid) from public, anon;
grant execute on function public.admin_failed_emails() to authenticated;
grant execute on function public.admin_retry_email(uuid) to authenticated;
