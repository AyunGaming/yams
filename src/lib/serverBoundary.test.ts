import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { NextRequest } from 'next/server'
import { POST as createGame } from '../app/api/games/route'
import { GET as players } from '../app/api/backoffice/players/route'
import { verifyPassword, generateJwt } from './authServer'

test('game creation rejects missing, invalid and expired cookies before database access', async () => {
  process.env.AUTH_JWT_SECRET = randomUUID()
  const player = { id: randomUUID(), email: 'player@example.invalid' }
  const expired = jwt.sign(player, process.env.AUTH_JWT_SECRET, { expiresIn: -60 })
  for (const token of ['', 'invalid', expired]) {
    const req = new NextRequest('http://localhost/api/games', {
      method: 'POST', headers: { cookie: 'yams_auth_token=' + token }
    })
    assert.equal((await createGame(req)).status, 401)
  }

  const req = new NextRequest('http://localhost/api/backoffice/players', {
    headers: { cookie: 'yams_auth_token=' + generateJwt(player).token }
  })
  assert.equal((await players(req)).status, 404)
})

test('legacy placeholder is refused even on bcrypt match, fresh passwords work', async t => {
  const sql = readFileSync('supabase/migrations/013_link_auth_local_with_users.sql', 'utf8')
  const placeholder = sql.match(/\$2a\$[^']+/)?.[0]
  assert.ok(placeholder)
  const fresh = await bcrypt.hash('test-only', 4)
  assert.ok(await verifyPassword('test-only', fresh))
  t.mock.method(bcrypt, 'compare', async () => true)
  assert.equal(await verifyPassword('test-only', placeholder), false)
})
