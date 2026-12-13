// No external database URL is accepted. All fixtures live in disposable containers.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'

const read = file => readFileSync(file, 'utf8')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const directory = 'supabase/migrations/'
const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort()
const migration = '032_server_only.sql'

function schema(core) {
  const sql = [read('tests/sql/bootstrap.sql')]
  for (const file of files) {
    const source = read(directory + file)
    // Reconcile historical gaps only in the empty fixture. Never replay on a live DB.
    if (/^(005|010)_/.test(file)) sql.push('DROP VIEW public.leaderboard;')
    if (file.startsWith('014_')) sql.push('ALTER TABLE public.games DROP CONSTRAINT games_owner_fkey;')
    if (file.startsWith('021_')) sql.push('ALTER TABLE public.achievements ADD COLUMN is_active boolean DEFAULT true;')
    if (core && /^(018_add|022_backoffice|025_)/.test(file)) {
      if (file.startsWith('022_backoffice')) {
        // Only the score evidence objects exist in this variant.
        for (const pattern of [
          /CREATE TABLE IF NOT EXISTS public\.game_score_actions[\s\S]+?\);/,
          /CREATE OR REPLACE FUNCTION public\.record_score_action_and_snapshot[\s\S]+?\$\$;/
        ]) sql.push(source.match(pattern)[0])
      }
      continue
    }
    if (file === migration) sql.push(read('supabase/audit_server_only.sql'), source)
    sql.push(source) // Apply the hotfix twice to check repeatability.
  }
  sql.push(read('supabase/audit_server_only.sql'))
  return sql.join('\n') + '\n' + read('tests/sql/security.sql')
}

async function verify(core) {
  const password = randomUUID()
  const db = docker('run','--rm','-d','-p','127.0.0.1::3000','-e','POSTGRES_PASSWORD=' + password,'postgres:17')
  let api
  try {
    for (let i=0; i<60; i++) {
      try { docker('exec',db,'pg_isready','-h','127.0.0.1','-U','postgres'); break }
      catch { await wait(500) }
    }
    execFileSync('docker',['exec','-i',db,'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1'], {
      input: schema(core), stdio: ['pipe','ignore','inherit']
    })
    // An indirect grant must abort the migration, even if direct ACLs are clean.
    const psql = ['exec','-i',db,'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1']
    const run = input => execFileSync('docker',psql,{input, stdio:['pipe','ignore','pipe']})
    run('CREATE ROLE inherited_reader; GRANT SELECT ON public.users TO inherited_reader; GRANT inherited_reader TO anon;')
    assert.throws(() => run(read(directory + migration)), error =>
      String(error.stderr).includes('Inherited privileges on users for anon'))
    run('REVOKE inherited_reader FROM anon;')

    const secret = randomUUID()
    api = docker('run','--rm','-d','--network','container:' + db,
      '-e','PGRST_DB_URI=postgres://postgres:' + password + '@127.0.0.1/postgres',
      '-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_JWT_SECRET=' + secret,'postgrest/postgrest:v12.2.12')
    const url = 'http://' + docker('port',db,'3000/tcp')
    for (let i=0; i<40; i++) {
      try { if ((await fetch(url)).ok) break } catch { /* waiting for schema cache */ }
      await wait(250)
    }
    for (const role of ['anon','authenticated','service_role']) {
      const headers = { Authorization: 'Bearer ' + jwt.sign({role},secret,{expiresIn:120}), 'Content-Type':'application/json' }
      for (const resource of ['users','auth_local_users','password_reset_tokens','leaderboard','game_results']) {
        const response = await fetch(url + '/' + resource + '?limit=0',{headers})
        assert.equal(response.status,role === 'service_role' ? 200 : role === 'anon' ? 401 : 403,role + '/' + resource + ' ' + response.status)
      }
      const response = await fetch(url + '/rpc/consume_auth_rate_limit',{headers, method:'POST',
        body: JSON.stringify({p_bucket:'fixture',p_limit:2,p_window_seconds:60})})
      assert.equal(response.status,role === 'service_role' ? 200 : role === 'anon' ? 401 : 403)
    }
    if (!core) execFileSync(process.execPath,['--import','tsx','tests/server-only.ts'], {
      stdio:'inherit', env: { ...process.env, SUPABASE_URL:url,
        SUPABASE_SERVICE_ROLE_KEY:jwt.sign({role:'service_role'},secret,{expiresIn:120}) }
    })
    console.log('PostgreSQL + PostgREST PASS',core ? 'core' : 'main')
  } finally {
    if (api) docker('stop','-t','1',api)
    docker('stop','-t','1',db)
  }
}
await verify(true)
await verify(false)
