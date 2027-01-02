-- Expense Splitter: full database setup for a NEW Supabase project.
-- Supabase > SQL Editor > New query: paste the whole file and press Run.

create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  name text,
  email text
);
create table public.groups (
  id bigint generated always as identity primary key,
  name text not null,
  created_by uuid not null references public.profiles
);
create table public.group_members (
  group_id bigint references public.groups,
  user_id uuid references public.profiles,
  primary key (group_id, user_id)
);
create table public.expenses (
  id bigint generated always as identity primary key,
  group_id bigint references public.groups,
  title text,
  paise int check (paise > 0),
  paid_by uuid references public.profiles
);
create table public.splits (
  expense_id bigint references public.expenses,
  user_id uuid,
  paise int check (paise >= 0),
  primary key (expense_id, user_id)
);
create table public.settlements (
  id bigint generated always as identity primary key,
  group_id bigint references public.groups,
  from_user uuid,
  to_user uuid,
  paise int check (paise > 0)
);

-- make a profile row when someone signs up
create function public.add_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles(id, name, email) values (new.id, new.raw_user_meta_data->>'name', new.email);
  return new;
end $$;
create trigger on_signup after insert on auth.users for each row execute function public.add_profile();

-- columns, functions and security rules
begin;

alter table public.group_members add column if not exists active boolean not null default true;
alter table public.groups add column if not exists invite_code uuid not null default gen_random_uuid();
alter table public.expenses add column if not exists category text not null default 'Other';
alter table public.expenses add column if not exists created_by uuid default auth.uid();
alter table public.expenses add column if not exists created_at timestamptz not null default now();
alter table public.settlements add column if not exists created_at timestamptz not null default now();

-- remove old functions (they are created again below)
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in
    ('create_group','add_member','add_expense','save_expense','delete_expense','record_settlement','join_group',
     'delete_group','rename_group','reset_invite','remove_member','update_name','member_balance','check_expense_change')
  loop execute 'drop function ' || f.sig; end loop;
end $$;

-- is the logged in user an active member of group g?
create or replace function public.is_member(g bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.group_members where group_id = g and user_id = auth.uid() and active)
$$;

-- balance in paise: plus = should receive, minus = has to pay
create function public.member_balance(g bigint, u uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce((select sum(paise) from public.expenses where group_id = g and paid_by = u), 0)
       - coalesce((select sum(s.paise) from public.splits s join public.expenses e on e.id = s.expense_id
                   where e.group_id = g and s.user_id = u), 0)
       + coalesce((select sum(paise) from public.settlements where group_id = g and from_user = u), 0)
       - coalesce((select sum(paise) from public.settlements where group_id = g and to_user = u), 0)
$$;

create function public.create_group(group_name text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare gid bigint;
begin
  if auth.uid() is null then raise exception 'Please log in'; end if;
  if length(trim(coalesce(group_name,''))) not between 1 and 50 then raise exception 'Group name must be 1 to 50 characters'; end if;
  insert into public.groups(name, created_by) values (trim(group_name), auth.uid()) returning id into gid;
  insert into public.group_members(group_id, user_id) values (gid, auth.uid());
  return gid;
end $$;

create function public.add_member(g bigint, member_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  if not public.is_member(g) then raise exception 'You are not a member of this group'; end if;
  select id into u from public.profiles where lower(email) = lower(trim(member_email)) limit 1;
  if u is null then raise exception 'No account found with this email. Ask your friend to sign up first.'; end if;
  if exists(select 1 from public.group_members where group_id = g and user_id = u and active) then
    raise exception 'This person is already in the group';
  end if;
  insert into public.group_members(group_id, user_id) values (g, u)
  on conflict (group_id, user_id) do update set active = true;
end $$;

create function public.join_group(code uuid) returns bigint
language plpgsql security definer set search_path = '' as $$
declare gid bigint;
begin
  if auth.uid() is null then raise exception 'Please log in'; end if;
  select id into gid from public.groups where invite_code = code for update;
  if gid is null then raise exception 'This invite link is not valid any more'; end if;
  insert into public.group_members(group_id, user_id) values (gid, auth.uid())
  on conflict (group_id, user_id) do update set active = true;
  return gid;
end $$;

create function public.rename_group(g bigint, new_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if length(trim(coalesce(new_name,''))) not between 1 and 50 then raise exception 'Group name must be 1 to 50 characters'; end if;
  update public.groups set name = trim(new_name) where id = g and created_by = auth.uid() and public.is_member(g);
  if not found then raise exception 'Only the group admin can rename the group'; end if;
end $$;

create function public.reset_invite(g bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.groups set invite_code = gen_random_uuid() where id = g and created_by = auth.uid() and public.is_member(g);
  if not found then raise exception 'Only the group admin can reset the invite link'; end if;
end $$;

-- admin removes someone, or a member leaves. Only when the balance is zero.
create function public.remove_member(g bigint, u uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare admin uuid;
begin
  select created_by into admin from public.groups where id = g for update;
  if not public.is_member(g) then raise exception 'You are not a member of this group'; end if;
  if u <> auth.uid() and admin <> auth.uid() then raise exception 'Only the group admin can remove members'; end if;
  if u = admin then raise exception 'The group admin cannot leave. Delete the group instead.'; end if;
  if public.member_balance(g, u) <> 0 then raise exception 'This person still has money to pay or receive. Settle up first.'; end if;
  update public.group_members set active = false where group_id = g and user_id = u and active;
  if not found then raise exception 'This person is not in the group'; end if;
  -- the old invite link stops working, so a removed person cannot join again with it
  update public.groups set invite_code = gen_random_uuid() where id = g;
end $$;

create function public.delete_group(g bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists(select 1 from public.groups where id = g and created_by = auth.uid() and public.is_member(g) for update) then
    raise exception 'Only the group admin can delete the group';
  end if;
  delete from public.splits where expense_id in (select id from public.expenses where group_id = g);
  delete from public.expenses where group_id = g;
  delete from public.settlements where group_id = g;
  delete from public.group_members where group_id = g;
  delete from public.groups where id = g;
end $$;

-- who may edit or delete an expense: the payer, the person who added it, or the admin
create function public.check_expense_change(x bigint) returns bigint
language plpgsql security definer set search_path = '' as $$
declare e public.expenses; admin uuid;
begin
  select * into e from public.expenses where id = x;
  if e.id is null or not public.is_member(e.group_id) then raise exception 'Expense not found'; end if;
  select created_by into admin from public.groups where id = e.group_id for update;
  if auth.uid() <> admin and auth.uid() <> e.paid_by and auth.uid() is distinct from e.created_by then
    raise exception 'Only the payer, the person who added it, or the admin can change this expense';
  end if;
  if exists(select 1 from public.group_members m where m.group_id = e.group_id and not m.active
            and (m.user_id = e.paid_by or exists(select 1 from public.splits s where s.expense_id = x and s.user_id = m.user_id))) then
    raise exception 'This expense includes a person who left the group, so it cannot be changed';
  end if;
  return e.group_id;
end $$;

-- p_id null = new expense, otherwise edit. p_shares = [{"user_id": "...", "paise": 100}]
create function public.save_expense(p_id bigint, p_group bigint, p_title text, p_category text,
  p_payer uuid, p_paise int, p_shares jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare x bigint := p_id;
begin
  perform 1 from public.groups where id = p_group for update;
  if not public.is_member(p_group) then raise exception 'You are not a member of this group'; end if;
  if length(trim(coalesce(p_title,''))) not between 1 and 80 then raise exception 'Expense name must be 1 to 80 characters'; end if;
  if p_category is null or p_category not in ('Food','Travel','Stay','Shopping','Bills','Fun','Other') then raise exception 'Choose a category'; end if;
  if p_paise is null or p_paise <= 0 or p_paise > 1000000000 then raise exception 'Enter a valid amount'; end if;
  if not exists(select 1 from public.group_members where group_id = p_group and user_id = p_payer and active) then
    raise exception 'The payer is not in this group';
  end if;
  if p_shares is null or jsonb_array_length(p_shares) = 0 then raise exception 'Choose who shares this expense'; end if;
  if exists(select 1 from jsonb_to_recordset(p_shares) as s(user_id uuid, paise int)
            where s.paise is null or s.paise < 0 or s.user_id is null or not exists(
              select 1 from public.group_members m where m.group_id = p_group and m.user_id = s.user_id and m.active)) then
    raise exception 'A share is not valid';
  end if;
  if (select sum(s.paise) from jsonb_to_recordset(p_shares) as s(user_id uuid, paise int)) <> p_paise then
    raise exception 'Shares do not add up to the total';
  end if;
  if x is null then
    insert into public.expenses(group_id, title, category, paise, paid_by, created_by)
    values (p_group, trim(p_title), p_category, p_paise, p_payer, auth.uid()) returning id into x;
  else
    if public.check_expense_change(x) <> p_group then raise exception 'Expense not found'; end if;
    update public.expenses set title = trim(p_title), category = p_category, paise = p_paise, paid_by = p_payer where id = x;
    delete from public.splits where expense_id = x;
  end if;
  insert into public.splits(expense_id, user_id, paise)
  select x, s.user_id, s.paise from jsonb_to_recordset(p_shares) as s(user_id uuid, paise int);
  return x;
end $$;

create function public.delete_expense(x bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.check_expense_change(x);
  delete from public.splits where expense_id = x;
  delete from public.expenses where id = x;
end $$;

create function public.record_settlement(g bigint, p_from uuid, p_to uuid, p_paise int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.groups where id = g for update;
  if not public.is_member(g) then raise exception 'You are not a member of this group'; end if;
  if p_from = p_to or p_paise is null or p_paise <= 0
     or p_paise > -public.member_balance(g, p_from) or p_paise > public.member_balance(g, p_to) then
    raise exception 'This payment does not match the balance. Refresh and try again.';
  end if;
  insert into public.settlements(group_id, from_user, to_user, paise) values (g, p_from, p_to, p_paise);
end $$;

create function public.update_name(new_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if length(trim(coalesce(new_name,''))) not between 1 and 40 then raise exception 'Name must be 1 to 40 characters'; end if;
  update public.profiles set name = trim(new_name) where id = auth.uid();
end $$;

-- only logged in users may call the functions; helpers are internal
revoke execute on function
  public.is_member(bigint), public.member_balance(bigint,uuid), public.create_group(text), public.add_member(bigint,text),
  public.join_group(uuid), public.rename_group(bigint,text), public.reset_invite(bigint), public.remove_member(bigint,uuid),
  public.delete_group(bigint), public.check_expense_change(bigint), public.save_expense(bigint,bigint,text,text,uuid,int,jsonb),
  public.delete_expense(bigint), public.record_settlement(bigint,uuid,uuid,int), public.update_name(text)
  from public, anon;
revoke execute on function public.member_balance(bigint,uuid), public.check_expense_change(bigint) from authenticated;
grant execute on function
  public.is_member(bigint), public.create_group(text), public.add_member(bigint,text), public.join_group(uuid),
  public.rename_group(bigint,text), public.reset_invite(bigint), public.remove_member(bigint,uuid), public.delete_group(bigint),
  public.save_expense(bigint,bigint,text,text,uuid,int,jsonb), public.delete_expense(bigint),
  public.record_settlement(bigint,uuid,uuid,int), public.update_name(text)
  to authenticated;

-- logged in users can only READ their own groups; every change goes through the functions above
revoke insert, update, delete on public.profiles, public.groups, public.group_members,
  public.expenses, public.splits, public.settlements from authenticated, anon;
grant select on public.profiles, public.groups, public.group_members,
  public.expenses, public.splits, public.settlements to authenticated;

alter table public.profiles enable row level security;
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.expenses enable row level security;
alter table public.splits enable row level security;
alter table public.settlements enable row level security;

drop policy if exists "read profiles" on public.profiles;
create policy "read profiles" on public.profiles for select to authenticated using (
  id = auth.uid() or exists(select 1 from public.group_members m where m.user_id = profiles.id and public.is_member(m.group_id)));
drop policy if exists "read groups" on public.groups;
create policy "read groups" on public.groups for select to authenticated using (public.is_member(id));
drop policy if exists "read members" on public.group_members;
create policy "read members" on public.group_members for select to authenticated using (public.is_member(group_id));
drop policy if exists "read expenses" on public.expenses;
create policy "read expenses" on public.expenses for select to authenticated using (public.is_member(group_id));
drop policy if exists "read splits" on public.splits;
create policy "read splits" on public.splits for select to authenticated using (
  exists(select 1 from public.expenses e where e.id = expense_id and public.is_member(e.group_id)));
drop policy if exists "read settlements" on public.settlements;
create policy "read settlements" on public.settlements for select to authenticated using (public.is_member(group_id));

commit;
notify pgrst, 'reload schema';
