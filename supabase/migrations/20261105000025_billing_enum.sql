-- 0025 Billing enums (Phase 7). New enum values must be committed before any function or row uses
-- them, so they live in their own migration ahead of 0026.

alter type public.subscription_status add value if not exists 'restricted' after 'past_due';

create type public.billing_interval as enum ('month', 'year');
