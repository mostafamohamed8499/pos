-- Email retry job, review fixes:
-- 1. An email whose send crashed every time reaches the try limit with no last_error. It was neither claimed nor
--    listed, so nobody saw it. admin_failed_emails now lists every unsent email that is out of tries.
-- 2. admin_retry_email cleared the claim of a send in progress, so a second cron could send the same email.
--    A retry now leaves the claim alone (worst case the email waits out the 5-minute lease).

create or replace function public.admin_failed_emails()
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
          where sent_at is null and (last_error is not null or attempts >= private.email_max_attempts())
          order by (attempts >= private.email_max_attempts()) desc, created_at desc limit 100) e
    join public.organizations o on o.id = e.org_id
    join auth.users u on u.id = e.to_user_id
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_retry_email(p_id uuid)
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
  set attempts = 0, next_attempt_at = now()
  where id = p_id and sent_at is null
  returning * into v;
  if v.id is null then
    raise exception 'Not found' using errcode = 'P0001', hint = 'not_found';
  end if;
  perform private.platform_audit(v.org_id, 'platform.email_retry', 'email_outbox', v.id, null,
    jsonb_build_object('kind', v.kind, 'last_error', v.last_error));
end;
$$;
