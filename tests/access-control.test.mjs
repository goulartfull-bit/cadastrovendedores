import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../dist/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../supabase/migrations/202610190001_gn_access_control.sql', import.meta.url), 'utf8');
const edge = readFileSync(new URL('../supabase/functions/manage-users/index.ts', import.meta.url), 'utf8');

test('M5 is restricted by server-side row scope', () => {
  assert.match(migration, /can_access_m5\(manager, codigo\)/);
  assert.match(migration, /GERENTE_NEGOCIO[\s\S]*u\.manager = row_manager/);
  assert.match(migration, /LOJA[\s\S]*row_code[\s\S]*any\(u\.store_codes\)/);
});

test('direct navigation is denied when the menu permission is absent', () => {
  assert.match(app, /if \(gnViews\.includes\(viewName\) && !hasViewPermission\(viewName\)\)/);
  assert.match(app, /get_my_access_profile/);
});

test('existing administrators can sign in before the profile migration is deployed', () => {
  assert.match(app, /Compatibilidade durante a janela entre o deploy do frontend e a migração/);
  assert.match(app, /rest\/v1\/rpc\/is_admin/);
  assert.match(app, /legacyAdmin !== true/);
  assert.match(app, /access_role: 'ADMINISTRADOR', legacy: true/);
});

test('legacy backend loads real managers from M5 without allowing unsafe saves', () => {
  assert.match(app, /async function loadLegacyAccessCatalog/);
  assert.match(app, /administrativo_m5\?select=manager,codigo,data/);
  assert.match(app, /accessManagers = catalog\.managers/);
  assert.match(app, /if \(!accessBackendSupportsScopes\) throw new Error/);
});

test('access form includes role, GN, multiple stores and menu permissions', () => {
  for (const expected of ['ADMINISTRADOR', 'GERENTE_NEGOCIO', 'LOJA', 'access-store-list', 'administrativo', 'gestao-banco']) {
    assert.ok(html.includes(expected), `missing ${expected}`);
  }
  assert.match(edge, /Selecione pelo menos uma loja autorizada/);
  assert.match(edge, /O GN selecionado não existe na base atual/);
});

test('deactivation preserves history and session revocation is enforced', () => {
  assert.match(edge, /Exclusão permanente desabilitada/);
  assert.match(edge, /REVOKE_SESSIONS/);
  assert.match(migration, /sessions_revoked_at/);
  assert.doesNotMatch(migration, /policy "Administradores autorizados podem excluir acessos"/);
});

test('sensitive administration stays limited to explicitly authorized administrators', () => {
  assert.match(migration, /access_role = 'ADMINISTRADOR'/);
  assert.match(migration, /has_gn_permission\('gestao-banco'\)/);
  assert.match(edge, /caller\.permissions\?\.acessos !== true/);
});

test('browser does not load a bundled M5 data fallback', () => {
  assert.doesNotMatch(app, /m5-thiago-completa\.json/);
  assert.doesNotMatch(app, /suppliedProductSummaries/);
});

test('current M5 month is detected from the column immediately before TEND', () => {
  assert.match(app, /monthlyResultColumns = monthColumns\.filter/);
  assert.match(app, /m5\.realizado = monthlyResultColumns\.at\(-1\)/);
  assert.match(app, /reportingMonthColumns = monthlyResultColumns\.slice\(-6\)/);
  assert.doesNotMatch(app, /realizado: columnIndex\(mh, 'OUT-26'\)/);
  assert.doesNotMatch(app, /totals\.months\.get\('OUT-26'\)/);
});

test('regional profiles use the registered regional and ignore manually supplied store codes', async () => {
  const rules = edge.slice(edge.indexOf('const roles ='), edge.indexOf('async function audit'));
  const validate = runInNewContext(stripTypeScriptTypes(rules) + '\nvalidatedProfile');
  const admin = {
    from(table) {
      assert.equal(table, 'store_regions');
      return { select: () => ({ eq(column, value) {
        assert.equal(column, 'regional');
        return { count: value === 'Regional 2' ? 4 : 0 };
      } }) };
    }
  };
  const input = {
    access_role: 'REGIONAL', regional: 'Regional 2', store_codes: ['JFZ4'],
    permissions: { administrativo: true, acessos: true, 'gestao-banco': true }
  };
  const profile = await validate(admin, input);
  assert.equal(profile.regional, 'Regional 2');
  assert.equal(profile.store_codes.length, 0);
  assert.equal(profile.permissions.administrativo, true);
  assert.equal(profile.permissions.acessos, false);
  assert.equal(profile.permissions['gestao-banco'], false);
  await assert.rejects(validate(admin, { ...input, regional: 'Regional 4' }), /não tem lojas/);
  await assert.rejects(validate(admin, { ...input, regional: '' }), /Selecione a regional/);
});

test('regional scope follows store assignments and restricts seller records as well as M5', () => {
  const sql = readFileSync(new URL('../supabase/migrations/202611300005_regional_access.sql', import.meta.url), 'utf8');
  assert.match(sql, /store\.code = upper\(btrim\(row_code\)\) and store\.regional = profile\.regional/);
  assert.match(sql, /on public\.vendedores as restrictive for all to authenticated/);
  assert.match(sql, /with check \(public\.within_regional_store_scope\(data ->> 'codigo'\)\)/);
  assert.match(sql, /and not notify_new_registration/);
});

test('editing a login sends the original e-mail separately from the replacement', () => {
  const payloadSource = app.slice(app.indexOf('function accessPayloadFromForm'), app.indexOf('function renderAccessUsers'));
  const payload = runInNewContext(payloadSource + '\naccessPayloadFromForm()', {
    FormData: function () { return [['email', 'novo@example.com'], ['regional', 'Regional 2']]; },
    accessForm: { querySelectorAll: () => [] },
    accessBackendSupportsEmailEdit: true,
    editingAccessUser: { email: 'original@example.com', id: 'same-auth-id', active: true },
    selectedAccessStores: () => []
  });
  assert.equal(payload.email, 'original@example.com');
  assert.equal(payload.new_email, 'novo@example.com');
  assert.equal(payload.id, 'same-auth-id');
  assert.equal(payload.regional, 'Regional 2');
  assert.match(edge, /target\.user\?\.email\?\.toLowerCase\(\) !== email/);
  assert.match(edge, /updateUserById\(id, \{ email: newEmail/);
  assert.match(edge, /sign_in_again: isSelf && emailChanged/);
});
