import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const allowedOrigins = new Set(['https://goulartfull-bit.github.io', 'http://127.0.0.1:4173', 'http://localhost:4173']);
const roles = new Set(['ADMINISTRADOR', 'GERENTE_NEGOCIO', 'LOJA', 'REGIONAL']);
const permissionKeys = ['acoes', 'vendedores', 'bd-vendedores', 'administrativo', 'gestao-banco', 'acessos'];

function corsHeaders(request: Request) {
  const origin = request.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': allowedOrigins.has(origin) ? origin : 'https://goulartfull-bit.github.io',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Content-Type': 'application/json'
  };
}
function json(request: Request, body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: corsHeaders(request) }); }

function normalizedPermissions(value: unknown, role: string) {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const permissions = Object.fromEntries(permissionKeys.map((key) => [key, input[key] === true]));
  if (role !== 'ADMINISTRADOR') { permissions.acessos = false; permissions['gestao-banco'] = false; }
  return permissions;
}

async function validatedProfile(admin: ReturnType<typeof createClient>, payload: Record<string, unknown>) {
  const accessRole = String(payload.access_role || '').toUpperCase();
  if (!roles.has(accessRole)) throw new Error('Selecione um tipo de acesso válido.');
  const manager = accessRole === 'GERENTE_NEGOCIO' ? String(payload.manager || '').trim() : null;
  const storeCodes = accessRole === 'LOJA' ? [...new Set((Array.isArray(payload.store_codes) ? payload.store_codes : []).map((code) => String(code).trim().toUpperCase()).filter(Boolean))] : [];
  const regional = accessRole === 'REGIONAL' ? String(payload.regional || '').trim() : null;
  if (accessRole === 'REGIONAL') {
    if (!regional) throw new Error('Selecione a regional autorizada.');
    const { count, error } = await admin.from('store_regions').select('code', { count: 'exact', head: true }).eq('regional', regional);
    if (error) throw error;
    if (!count) throw new Error('A regional selecionada não tem lojas cadastradas.');
  }
  if (accessRole === 'GERENTE_NEGOCIO') {
    if (!manager) throw new Error('Selecione o GN autorizado.');
    const { count } = await admin.from('administrativo_m5').select('*', { count: 'exact', head: true }).eq('manager', manager);
    if (!count) throw new Error('O GN selecionado não existe na base atual.');
  }
  if (accessRole === 'LOJA') {
    if (!storeCodes.length) throw new Error('Selecione pelo menos uma loja autorizada.');
    const { data: rows, error } = await admin.from('administrativo_m5').select('codigo').in('codigo', storeCodes);
    if (error) throw error;
    const validCodes = new Set((rows || []).map((row) => String(row.codigo).toUpperCase()));
    if (storeCodes.some((code) => !validCodes.has(code))) throw new Error('Uma ou mais lojas não existem na base atual.');
  }
  const permissions = normalizedPermissions(payload.permissions, accessRole);
  if (!Object.values(permissions).some(Boolean)) throw new Error('Selecione ao menos uma funcionalidade permitida.');
  return { access_role: accessRole, manager, store_codes: storeCodes, permissions, ...(regional ? { regional } : {}) };
}

async function audit(admin: ReturnType<typeof createClient>, targetEmail: string, changedBy: string, action: string, previousValue: unknown, newValue: unknown) {
  const { error } = await admin.from('access_permission_audit').insert({ target_email: targetEmail, changed_by: changedBy, action, previous_value: previousValue, new_value: newValue });
  if (error) throw error;
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(request) });
  try {
    const authorization = request.headers.get('Authorization');
    if (!authorization?.startsWith('Bearer ')) return json(request, { message: 'Acesso não autorizado.' }, 401);
    const authClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authorization } }, auth: { persistSession: false } });
    const { data: { user }, error: userError } = await authClient.auth.getUser();
    if (userError || !user?.email) return json(request, { message: 'Sessão inválida ou expirada.' }, 401);
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
    const callerEmail = user.email.toLowerCase();
    const { data: caller } = await admin.from('admin_users').select('active,access_role,permissions,sessions_revoked_at,auth_user_id').eq('email', callerEmail).maybeSingle();
    const token = authorization.slice(7);
    const issuedAt = (() => { try { return Number(JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).iat || 0) * 1000; } catch { return 0; } })();
    const tokenWasRevoked = caller?.sessions_revoked_at && issuedAt <= new Date(caller.sessions_revoked_at).getTime();
    if (!caller?.active || (caller.auth_user_id && caller.auth_user_id !== user.id) || tokenWasRevoked || caller.access_role !== 'ADMINISTRADOR' || caller.permissions?.acessos !== true) return json(request, { message: 'Seu usuário não possui permissão para gerenciar acessos.' }, 403);

    if (request.method === 'GET') {
      const [{ data: authData, error: authError }, { data: accessRows, error: accessError }, { data: m5Rows, error: m5Error }, { data: regionRows, error: regionError }, { data: emailEditAvailable }] = await Promise.all([
        admin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
        admin.from('admin_users').select('*'),
        admin.from('administrativo_m5').select('manager,codigo,data'),
        admin.from('store_regions').select('code,regional'),
        admin.rpc('access_email_edit_available')
      ]);
      if (authError) throw authError; if (accessError) throw accessError; if (m5Error) throw m5Error; if (regionError) throw regionError;
      const status = new Map((accessRows || []).map((row) => [row.email, row]));
      const users = authData.users.flatMap((item) => {
        const profile = item.email ? status.get(item.email.toLowerCase()) : undefined;
        if (!profile) return [];
        const { active, notify_new_registration, access_role, manager, store_codes, permissions, created_at, updated_at, sessions_revoked_at, regional } = profile;
        return [{
          id: item.id, email: profile.email, last_sign_in_at: item.last_sign_in_at,
          active, notify_new_registration, access_role, manager, store_codes,
          permissions, created_at, updated_at, sessions_revoked_at, regional
        }];
      });
      const regionByCode = new Map((regionRows || []).map((row) => [String(row.code).toUpperCase(), row.regional]));
      const codesByRegional = new Map<string, string[]>();
      for (const [code, regional] of regionByCode) {
        if (!codesByRegional.has(regional)) codesByRegional.set(regional, []);
        codesByRegional.get(regional)!.push(code);
      }
      const regionals = [...codesByRegional].sort(([a], [b]) => a.localeCompare(b, 'pt-BR'))
        .map(([name, codes]) => ({ name, codes: codes.sort() }));
      const storeMap = new Map<string, { code: string; pdv: string; regional: string; manager: string }>();
      for (const row of m5Rows || []) {
        const code = String(row.codigo || '').trim().toUpperCase();
        if (!code || storeMap.has(code)) continue;
        storeMap.set(code, { code, pdv: String(row.data?.pdv || 'Sem nome'), regional: regionByCode.get(code) || 'Sem regional', manager: String(row.manager || '') });
      }
      const managers = [...new Set((m5Rows || []).map((row) => String(row.manager || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
      return json(request, {
        users, managers, stores: [...storeMap.values()].sort((a, b) => a.code.localeCompare(b.code)),
        email_edit_available: emailEditAvailable === true,
        ...(accessRows?.some((row) => Object.hasOwn(row, 'regional')) ? { regionals } : {})
      });
    }

    const payload = await request.json().catch(() => ({})) as Record<string, unknown>;
    const email = String(payload.email || '').trim().toLowerCase();
    if (request.method === 'POST') {
      const password = String(payload.password || '');
      if (!/^\S+@\S+\.\S+$/.test(email)) return json(request, { message: 'Informe um e-mail válido.' }, 400);
      if (password.length < 8) return json(request, { message: 'A senha provisória deve ter ao menos 8 caracteres.' }, 400);
      const profile = await validatedProfile(admin, payload);
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) return json(request, { message: error.message }, 400);
      const newValue = { email, active: true, notify_new_registration: profile.access_role !== 'REGIONAL' && payload.notify_new_registration === true, auth_user_id: data.user.id, ...profile };
      const { error: insertError } = await admin.from('admin_users').upsert({ ...newValue, updated_at: new Date().toISOString() });
      if (insertError) { await admin.auth.admin.deleteUser(data.user.id); throw insertError; }
      await audit(admin, email, callerEmail, 'CREATE', null, newValue);
      return json(request, { user: { id: data.user.id, ...newValue, created_at: data.user.created_at } }, 201);
    }

    const id = String(payload.id || '');
    if (!id || !email) return json(request, { message: 'Usuário inválido.' }, 400);
    const isSelf = email === callerEmail;
    const { data: previous } = await admin.from('admin_users').select('*').eq('email', email).maybeSingle();
    if (!previous) return json(request, { message: 'Usuário não encontrado.' }, 404);
    if (request.method === 'PATCH') {
      if (payload.action === 'revoke_sessions') {
        const now = new Date().toISOString();
        const { error } = await admin.from('admin_users').update({ sessions_revoked_at: now, updated_at: now }).eq('email', email);
        if (error) throw error;
        await audit(admin, email, callerEmail, 'REVOKE_SESSIONS', previous, { ...previous, sessions_revoked_at: now });
        return json(request, { success: true });
      }
      const active = payload.active === true;
      if (isSelf && !active) return json(request, { message: 'Você não pode desativar o próprio acesso.' }, 400);
      const profile = await validatedProfile(admin, payload);
      if (isSelf && (profile.access_role !== 'ADMINISTRADOR' || profile.permissions.acessos !== true)) return json(request, { message: 'Você não pode remover a própria permissão de Controle de Acesso.' }, 400);
      const newValue = {
        active,
        notify_new_registration: profile.access_role !== 'REGIONAL' && payload.notify_new_registration === true,
        ...(previous.access_role === 'REGIONAL' ? { regional: null } : {}),
        ...profile,
        updated_at: new Date().toISOString(),
        ...(active ? {} : { sessions_revoked_at: new Date().toISOString() })
      };
      const newEmail = typeof payload.new_email === 'string' ? payload.new_email.trim().toLowerCase() : email;
      const emailChanged = newEmail !== email;
      if (emailChanged) {
        if (!/^\S+@\S+\.\S+$/.test(newEmail)) return json(request, { message: 'Informe um e-mail válido.' }, 400);
        const { data: available } = await admin.rpc('access_email_edit_available');
        if (available !== true) return json(request, { message: 'A edição de e-mail ainda não está disponível no servidor.' }, 503);

        const { data: target, error: targetError } = await admin.auth.admin.getUserById(id);
        if (targetError || target.user?.email?.toLowerCase() !== email || (previous.auth_user_id && previous.auth_user_id !== id)) {
          return json(request, { message: 'A conta foi alterada. Atualize a lista e tente novamente.' }, 409);
        }
        const { data: duplicate, error: duplicateError } = await admin.from('admin_users').select('email').eq('email', newEmail).maybeSingle();
        if (duplicateError) throw duplicateError;
        if (duplicate) return json(request, { message: 'Este e-mail já está cadastrado.' }, 409);

        if (!previous.auth_user_id) {
          const { data: linked, error: linkError } = await admin.from('admin_users').update({ auth_user_id: id })
            .eq('email', email).is('auth_user_id', null).select('email').maybeSingle();
          if (linkError || !linked) return json(request, { message: 'Não foi possível confirmar o vínculo com o login. Atualize a lista e tente novamente.' }, 409);
        }
        const { error: authError } = await admin.auth.admin.updateUserById(id, { email: newEmail, email_confirm: true });
        if (authError) {
          if (authError.code === 'email_exists' || authError.code === 'user_already_exists') {
            return json(request, { message: 'Este e-mail já está cadastrado.' }, 409);
          }
          return json(request, { message: 'Não foi possível alterar o e-mail do login.' }, 400);
        }
      }

      const update = admin.from('admin_users').update(newValue).eq('email', newEmail);
      if (emailChanged) update.eq('auth_user_id', id).eq('updated_at', previous.updated_at);
      const { data: updated, error } = await update.select('*').maybeSingle();
      if (error || !updated) {
        if (emailChanged) {
          await audit(admin, newEmail, callerEmail, 'EMAIL_UPDATE', previous, { ...previous, email: newEmail, auth_user_id: id });
          return json(request, { success: true, email_changed: true, permissions_updated: false, sign_in_again: isSelf });
        }
        if (error) throw error;
        return json(request, { message: 'A conta foi alterada. Atualize a lista e tente novamente.' }, 409);
      }
      await audit(admin, newEmail, callerEmail, emailChanged ? 'EMAIL_UPDATE' : 'UPDATE', previous, updated);
      return json(request, { success: true, email_changed: emailChanged, permissions_updated: true, sign_in_again: isSelf && emailChanged });
    }
    if (request.method === 'DELETE') return json(request, { message: 'Exclusão permanente desabilitada. Desative o usuário para preservar o histórico.' }, 405);
    return json(request, { message: 'Método não permitido.' }, 405);
  } catch (error) {
    console.error(error);
    return json(request, { message: error instanceof Error ? error.message : 'Erro interno.' }, 500);
  }
});
