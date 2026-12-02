-- EDUMAK: one-time email notifications when a loan first becomes overdue.
-- The private queue contains student email addresses and is never exposed to app users.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.overdue_email_notifications (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null unique references public.loans(id) on delete restrict,
  student_id uuid not null references public.profiles(id) on delete restrict,
  recipient_email text not null,
  student_name text not null,
  book_title text not null,
  due_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  sent_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists overdue_email_notifications_retry_idx
  on private.overdue_email_notifications(status, updated_at)
  where status in ('pending', 'failed', 'sending');

alter table private.overdue_email_notifications enable row level security;
revoke all on private.overdue_email_notifications from public, anon, authenticated, service_role;

-- Queue each still-active overdue loan once. The unique loan_id prevents duplicate notices.
create or replace function public.edumak_queue_overdue_notifications()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inserted integer;
begin
  insert into private.overdue_email_notifications
    (loan_id, student_id, recipient_email, student_name, book_title, due_at)
  select
    l.id,
    p.id,
    coalesce(nullif(pg_catalog.btrim(p.email), ''), ''),
    coalesce(nullif(pg_catalog.btrim(p.display_name), ''), 'Student'),
    l.book_title,
    l.due_at
  from public.loans as l
  join public.profiles as p on p.id = l.student_id
  where l.returned_at is null
    and l.due_at <= pg_catalog.now()
  on conflict (loan_id) do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;

-- Claim rows atomically so overlapping scheduled runs cannot send the same notice.
-- A stale "sending" row is recoverable after 15 minutes; failed sends retry up to 5 times.
create or replace function public.edumak_claim_overdue_notifications(p_limit integer default 25)
returns table (
  notification_id uuid,
  recipient_email text,
  student_name text,
  book_title text,
  due_at timestamptz,
  attempt_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with candidates as (
    select n.id
    from private.overdue_email_notifications as n
    where n.attempts < 5
      and (
        n.status in ('pending', 'failed')
        or (n.status = 'sending' and n.updated_at < pg_catalog.now() - interval '15 minutes')
      )
    order by n.due_at asc
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 25), 100))
  )
  update private.overdue_email_notifications as n
  set status = 'sending',
      attempts = n.attempts + 1,
      updated_at = pg_catalog.now(),
      last_error = null
  from candidates as c
  where n.id = c.id
  returning n.id, n.recipient_email, n.student_name, n.book_title, n.due_at, n.attempts;
end;
$$;

create or replace function public.edumak_finish_overdue_notification(
  p_notification_id uuid,
  p_sent boolean,
  p_error text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update private.overdue_email_notifications
  set status = case when p_sent then 'sent' else 'failed' end,
      sent_at = case when p_sent then pg_catalog.now() else null end,
      last_error = case when p_sent then null else pg_catalog.left(coalesce(p_error, 'Email delivery failed'), 1000) end,
      updated_at = pg_catalog.now()
  where id = p_notification_id
    and status = 'sending';
end;
$$;

revoke all on function public.edumak_queue_overdue_notifications() from public, anon, authenticated;
revoke all on function public.edumak_claim_overdue_notifications(integer) from public, anon, authenticated;
revoke all on function public.edumak_finish_overdue_notification(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.edumak_queue_overdue_notifications() to service_role;
grant execute on function public.edumak_claim_overdue_notifications(integer) to service_role;
grant execute on function public.edumak_finish_overdue_notification(uuid, boolean, text) to service_role;
