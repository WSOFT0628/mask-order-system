-- 口罩訂購助手 v3.6.8：代訂紀錄刪除依角色權限把關
-- 請在 Supabase SQL Editor 執行本檔一次（可重複執行）。
-- 本檔已包含 v3.6.7 的全部內容；尚未執行 v3.6.7 者直接執行本檔即可。

create or replace function public.mask_save_state(p_data jsonb,p_expected_version bigint default 0)
returns table(new_version bigint,saved_at timestamptz)
language plpgsql security definer set search_path=public as $$
declare
  current_version bigint;
  current_data jsonb;
  protected_keys text[] := '{}';
  k text;
  kept_orders jsonb;
begin
  if not public.mask_has_permission('order_edit') then raise exception 'PERMISSION_DENIED'; end if;
  if p_data is null or jsonb_typeof(p_data)<>'object' then raise exception 'INVALID_STATE'; end if;
  select s.version,s.data into current_version,current_data from public.mask_app_state s where s.id='main' for update;
  if current_version is null then
    insert into public.mask_app_state(id,data,version,updated_at,updated_by) values('main',p_data,1,now(),auth.uid());
    return query select 1::bigint,now(); return;
  end if;
  if current_version<>p_expected_version then raise exception 'SYNC_CONFLICT'; end if;

  -- 沒有對應權限的區塊一律沿用雲端現有內容，訂單等其他修改照常儲存。
  -- 「備份與還原」權限可還原整份資料，因此不受限制。
  if not public.mask_has_permission('backup_manage') then
    if not public.mask_has_permission('catalog_manage') and not public.mask_has_permission('price_manage') then
      protected_keys := protected_keys || array['catalog','templates','activeTemplateId'];
    end if;
    if not public.mask_has_permission('catalog_manage') then protected_keys := protected_keys || array['shortcuts']; end if;
    if not public.mask_has_permission('settings_manage') then protected_keys := protected_keys || array['settings']; end if;
    foreach k in array protected_keys loop
      if current_data ? k then p_data := jsonb_set(p_data,array[k],current_data->k,true); else p_data := p_data - k; end if;
    end loop;

    -- 沒有「刪除訂單紀錄」權限時，雲端既有的代訂紀錄不可被移除。
    if not public.mask_has_permission('record_delete') and jsonb_typeof(current_data->'orders')='array' then
      if jsonb_typeof(p_data->'orders') is distinct from 'array' then p_data := jsonb_set(p_data,'{orders}','[]'::jsonb,true); end if;
      select jsonb_agg(o.item order by o.n) into kept_orders
      from jsonb_array_elements(current_data->'orders') with ordinality o(item,n)
      where not exists(select 1 from jsonb_array_elements(p_data->'orders') x where x->>'id'=o.item->>'id');
      if kept_orders is not null then p_data := jsonb_set(p_data,'{orders}',(p_data->'orders')||kept_orders); end if;
    end if;
  end if;

  update public.mask_app_state set data=p_data,version=version+1,updated_at=now(),updated_by=auth.uid() where id='main';
  return query select current_version+1,now();
end; $$;

revoke execute on function public.mask_save_state(jsonb,bigint) from public,anon;
grant execute on function public.mask_save_state(jsonb,bigint) to authenticated;
