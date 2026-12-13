import { POST as register } from '../src/app/api/auth/register/route'
import { POST as requestReset } from '../src/app/api/auth/request-reset/route'
import { authenticateBackofficePassword, createSessionToken, requireBackoffice } from '../src/lib/backofficeAuth'
import { hashOpaqueToken } from '../src/lib/backofficeCrypto'
import { hashPassword } from '../src/lib/authServer'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import type { Server, Socket } from 'socket.io'
import { registerUser, confirmEmailToken, authenticateUser, getUserProfileById, generateJwt } from '../src/lib/authServer'
import { createAdminClient } from '../src/lib/supabase/admin'
import { POST as logout } from '../src/app/api/auth/logout/route'
import { POST as reset } from '../src/app/api/auth/reset-password/route'
import { POST as createGame } from '../src/app/api/games/route'
import { POST as createTicket } from '../src/app/api/tickets/route'
import { GET as readTicket } from '../src/app/api/tickets/[id]/route'
import { PATCH as patchStats } from '../src/app/api/backoffice/players/[id]/stats/route'
import { setupRoomHandlers } from '../src/server/socketRoomHandlers'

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
  const otherToken = generateJwt(other).token
  for (const variant of ['classic', 'ascending', 'descending']) {
    const response = await createGame(request({ variant, owner: other.id }, token))
    assert.equal(response.status, 201)
    const { game } = await response.json()
    assert.equal(game.owner, id)
    const errors: string[] = []
    const handlers = new Map<string, (args: object) => Promise<void>>()
    const rooms = new Set<string>()
    const socket = {
      rooms, data: { authenticated: true, userId: other.id },
      on: (name: string, handler: (args: object) => Promise<void>) => handlers.set(name, handler),
      emit: (name: string, value: { message: string }) => { if (name === 'error') errors.push(value.message) }
    }
    setupRoomHandlers({} as Server, socket as unknown as Socket, new Map(), db)
    const change = () => handlers.get('update_max_players')!({ roomId: game.id, maxPlayers: 8 })
    await change()
    rooms.add(game.id)
    await change()
    assert.match(errors[0], /refusé/)
    assert.match(errors[1], /hôte/)
  }
  const response = await createTicket(request({ title: 'Fixture', description: 'Ticket fixture' }, token))
  assert.equal(response.status, 201)
  const ticket = { params: Promise.resolve({ id: (await response.json()).data.id }) }
  assert.equal((await readTicket(request({}, token), ticket)).status, 200)
  assert.equal((await readTicket(request({}, otherToken), ticket)).status, 404)
  assert.equal((await patchStats(request({ values: { xp: 1 } }, token), { params: Promise.resolve({ id }) })).status, 404)
  assert.equal((await logout()).cookies.get('yams_auth_token')?.value, '')
  process.env.BACKOFFICE_JWT_SECRET = randomUUID()
  const staff = { id: randomUUID(), email: 'staff@example.invalid', role: 'operator' as const }
  const device = randomUUID()
  await db.from('backoffice_users').insert({ ...staff, password_hash: await hashPassword(fresh), totp_enabled: true }).throwOnError()
  assert.ok(await authenticateBackofficePassword(staff.email, fresh))
  await db.from('backoffice_devices').insert({ user_id: staff.id, token_hash: hashOpaqueToken(device),
    expires_at: new Date(Date.now() + 60000).toISOString() }).throwOnError()
  const session = createSessionToken({ sub: staff.id, email: staff.email, role: staff.role, sessionVersion: 1 })
  const staffReq = new NextRequest('http://localhost/api', { headers: {
    cookie: 'yams_bo_device=' + device + '; yams_bo_session=' + session
  } })
  assert.equal((await requireBackoffice(staffReq)).user?.id, staff.id)
  assert.equal((await requireBackoffice(staffReq, 'admin')).response?.status, 403)
  await db.from('backoffice_users').update({ session_version: 2 }).eq('id', staff.id).throwOnError()
  assert.equal((await requireBackoffice(staffReq)).response?.status, 404)
  console.log('Auth, games, room authorization and tickets PASS')
}
void verify()
