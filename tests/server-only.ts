import { generate } from 'otplib'
import { POST as staffLogin } from '../src/app/api/backoffice/auth/login/route'
import { POST as staffVerify } from '../src/app/api/backoffice/auth/verify/route'
import { GET as history } from '../src/app/api/history/route'
import { POST as register } from '../src/app/api/auth/register/route'
import { POST as requestReset } from '../src/app/api/auth/request-reset/route'
import { requireBackoffice } from '../src/lib/backofficeAuth'
import { createTotpEnrollment, encryptTotpSecret, hashOpaqueToken } from '../src/lib/backofficeCrypto'
import { hashPassword } from '../src/lib/authServer'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { play } from './socket-boundary'
import { registerUser, confirmEmailToken, authenticateUser, getUserProfileById, generateJwt } from '../src/lib/authServer'
import { createAdminClient } from '../src/lib/supabase/admin'
import { POST as logout } from '../src/app/api/auth/logout/route'
import { POST as reset } from '../src/app/api/auth/reset-password/route'
import { POST as createGame } from '../src/app/api/games/route'
import { POST as createTicket } from '../src/app/api/tickets/route'
import { GET as readTicket } from '../src/app/api/tickets/[id]/route'
import { PATCH as patchStats } from '../src/app/api/backoffice/players/[id]/stats/route'

async function verify() {
  const base = process.env.SUPABASE_URL
  if (!base || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Local test server required')
  // Supabase's gateway strips this prefix before forwarding to PostgREST.
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input))
    assert.ok(url.origin === base && url.pathname.startsWith('/rest/v1/'))
    url.pathname = url.pathname.slice('/rest/v1'.length)
    return realFetch(url, { ...init, redirect: 'error' })
  }
  process.env.AUTH_JWT_SECRET = randomUUID()
  const db = createAdminClient()!
  const email = 'player@example.invalid'
  const password = randomUUID()
  const registration = await registerUser({ email, password, username: 'Fixture' })
  await assert.rejects(authenticateUser(email, password), /non vérifié/)
  const { id } = await confirmEmailToken(registration.emailVerificationToken)
  await assert.rejects(confirmEmailToken(registration.emailVerificationToken))
  assert.equal((await authenticateUser(email, password)).user.id, id)
  assert.equal((await getUserProfileById(id)).username, 'Fixture')
  const { data } = await db.from('password_reset_tokens').insert({ user_id: id }).select('token').single()
  const fresh = randomUUID()
  const request = (body: object, token = '') => new NextRequest('http://localhost/api', {
    method: 'POST', headers: { cookie: 'yams_auth_token=' + token }, body: JSON.stringify(body)
  })
  for (const route of [register, requestReset]) {
    for (let i = 0; i < 5; i++) assert.equal((await route(request({}))).status, 400)
    assert.equal((await route(request({}))).status, 429)
  }
  const payload = { token: data!.token, password: fresh }
  assert.equal((await reset(request(payload))).status, 200)
  assert.equal((await reset(request(payload))).status, 400)
  await assert.rejects(authenticateUser(email, password))
  const { token } = await authenticateUser(email, fresh)
  const other = { id: randomUUID(), email: 'other@example.invalid' }
  await db.from('users').insert({ id: other.id, username: 'Teammate' }).throwOnError()
  const otherToken = generateJwt(other).token
  for (const variant of ['classic', 'ascending', 'descending']) {
    const response = await createGame(request({ variant, owner: other.id }, token))
    assert.equal(response.status, 201)
    const { game } = await response.json()
    assert.equal(game.owner, id)
    await play(db, game.id, token, otherToken)
  }
  assert.equal((await (await history(request({}, token))).json()).data.length, 3)
  const outsider = generateJwt({ id: randomUUID(), email: 'outsider@example.invalid' }).token
  assert.deepEqual((await (await history(request({}, outsider))).json()).data, [])
  const response = await createTicket(request({ title: 'Fixture', description: 'Ticket fixture' }, token))
  assert.equal(response.status, 201)
  const ticket = { params: Promise.resolve({ id: (await response.json()).data.id }) }
  assert.equal((await readTicket(request({}, token), ticket)).status, 200)
  assert.equal((await readTicket(request({}, otherToken), ticket)).status, 404)
  assert.equal((await patchStats(request({ values: { xp: 1 } }, token), { params: Promise.resolve({ id }) })).status, 404)
  assert.equal((await logout()).cookies.get('yams_auth_token')?.value, '')
  process.env.BACKOFFICE_JWT_SECRET = randomUUID()
  process.env.BACKOFFICE_TOTP_ENCRYPTION_KEY = randomBytes(32).toString('hex')
  const staff = { id: randomUUID(), email: 'staff@example.invalid', role: 'operator' as const }
  const device = randomUUID()
  const enrollment = createTotpEnrollment(staff.email)
  await db.from('backoffice_users').insert({ ...staff, password_hash: await hashPassword(fresh), totp_enabled: true,
    totp_secret_encrypted: encryptTotpSecret(enrollment.secret) }).throwOnError()
  await db.from('backoffice_devices').insert({ user_id: staff.id, token_hash: hashOpaqueToken(device),
    expires_at: new Date(Date.now() + 60000).toISOString() }).throwOnError()
  const staffPost = (body: object, challenge?: string) => new NextRequest('http://localhost/api', {
    method: 'POST', headers: { origin: 'http://localhost', cookie: 'yams_bo_device=' + device +
      (challenge ? '; yams_bo_challenge=' + challenge : '') }, body: JSON.stringify(body)
  })
  const challenge = (await staffLogin(staffPost({ email: staff.email, password: fresh }))).cookies.get('yams_bo_challenge')
  assert.ok(challenge?.value)
  assert.equal((await staffVerify(staffPost({ code: 'INVALID' }, challenge.value))).status, 400)
  const code = await generate({ secret: enrollment.secret })
  const session = (await staffVerify(staffPost({ code }, challenge.value))).cookies.get('yams_bo_session')?.value
  assert.ok(session)
  const staffReq = new NextRequest('http://localhost/api', { headers: {
    cookie: 'yams_bo_device=' + device + '; yams_bo_session=' + session
  } })
  assert.equal((await requireBackoffice(staffReq)).user?.id, staff.id)
  assert.equal((await requireBackoffice(staffReq, 'admin')).response?.status, 403)
  await db.from('backoffice_users').update({ session_version: 2 }).eq('id', staff.id).throwOnError()
  assert.equal((await requireBackoffice(staffReq)).response?.status, 404)
  const recoveryUser = '00000000-0000-0000-0000-000000000032'
  await assert.rejects(authenticateUser('recovery@example.invalid', fresh), /Identifiants invalides/)
  const recoveryToken = await db.from('password_reset_tokens').insert({user_id: recoveryUser}).select('token').single().throwOnError()
  assert.equal((await reset(request({token: recoveryToken.data!.token, password:fresh}))).status, 200)
  assert.equal((await authenticateUser('recovery@example.invalid', fresh)).user.id,recoveryUser)
  console.log('Auth, games, room authorization and tickets PASS')
}
void verify()
