-- 家族のだれかが支払い中なら、家族全員が使えるようにする
create or replace function public.family_access()
returns table(status text, plan text, trial_end timestamptz, current_period_end timestamptz)
language sql stable security definer set search_path = public as $$
  select s.status, s.plan, s.trial_end, s.current_period_end
  from public.subscriptions s
  where s.user_id = auth.uid()
     or s.user_id in (
       select m2.user_id from public.family_members m2
       where m2.family_id in (select m1.family_id from public.family_members m1 where m1.user_id = auth.uid()))
  order by case s.status when 'active' then 1 when 'trialing' then 2 when 'past_due' then 3 else 4 end
  limit 1;
$$;
revoke all on function public.family_access() from public, anon;
grant execute on function public.family_access() to authenticated;
