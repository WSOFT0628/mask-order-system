-- 口罩訂購助手 v3.6.5：權限檢查強化、自訂訂單狀態與歷史查詢
-- 請在 Supabase SQL Editor 執行本檔一次（可重複執行），再部署 mask-public-order。

begin;

-- 1. 權限檢查固定回傳 true 或 false。
create or replace function public.mask_has_permission(p_permission text)
returns boolean language sql stable security definer set search_path=public as $$
  select coalesce((
    select (rp.permissions->>p_permission)::boolean
    from public.mask_app_members m
    join public.mask_role_permissions rp on rp.role=m.role
    where m.user_id=auth.uid() and m.approved
  ),false);
$$;
revoke execute on function public.mask_has_permission(text) from public,anon;
grant execute on function public.mask_has_permission(text) to authenticated;

-- 2. 自訂訂單狀態：資料表只限制代碼格式，實際可用狀態由系統選項決定。
alter table public.mask_buyer_orders drop constraint if exists mask_buyer_orders_status_check;
alter table public.mask_buyer_orders add constraint mask_buyer_orders_status_check
  check (status ~ '^[a-z][a-z0-9_-]{1,31}$');

create or replace function public.mask_is_valid_order_status(p_status text)
returns boolean language sql stable security definer set search_path=public as $$
  select coalesce(p_status in ('pending','confirmed','contact','aggregated','cancelled','completed'),false)
    or exists(
      select 1 from public.mask_app_state s
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(s.data#>'{settings,systemOptions,orderStatuses}')='array'
          then s.data#>'{settings,systemOptions,orderStatuses}' else '[]'::jsonb end
      ) o
      where s.id='main' and o->>'code'=p_status
    );
$$;
revoke execute on function public.mask_is_valid_order_status(text) from public,anon,authenticated;

create or replace function public.mask_admin_update_buyer_order(p_order_id uuid,p_status text,p_customer jsonb default null)
returns void language plpgsql security definer set search_path=public as $$
begin
  if not public.mask_has_permission('record_apply') then raise exception 'PERMISSION_DENIED'; end if;
  if not public.mask_is_valid_order_status(p_status) then raise exception 'INVALID_STATUS'; end if;
  update public.mask_buyer_orders set status=p_status,customer=coalesce(p_customer,customer),reviewed_by=auth.uid(),updated_at=now()
  where id=p_order_id;
end; $$;

create or replace function public.mask_admin_bulk_update_buyer_orders(p_order_ids uuid[],p_status text)
returns integer language plpgsql security definer set search_path=public as $$
declare v_count integer;
begin
  if not public.mask_has_permission('record_apply') then raise exception 'PERMISSION_DENIED'; end if;
  if not public.mask_is_valid_order_status(p_status) then raise exception 'INVALID_STATUS'; end if;
  if coalesce(array_length(p_order_ids,1),0)=0 then return 0; end if;
  update public.mask_buyer_orders
  set status=p_status,reviewed_by=auth.uid(),updated_at=now()
  where id=any(p_order_ids);
  get diagnostics v_count = row_count;
  return v_count;
end; $$;

-- 3. 買家以姓名查詢歷史訂單時使用的索引。
create index if not exists mask_buyer_orders_customer_name_idx
  on public.mask_buyer_orders ((customer->>'name'),created_at desc);

commit;
