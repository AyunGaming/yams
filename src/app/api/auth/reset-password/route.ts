import { NextRequest, NextResponse } from 'next/server'
import { hashPassword } from '@/lib/authServer'
import { createAdminClient } from '@/lib/supabase/admin'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null)
  const { token, password } = body ?? {}
  if (typeof token !== 'string' || typeof password !== 'string') {
    return NextResponse.json({ error: 'Le lien et le nouveau mot de passe sont requis.' }, { status: 400 })
  }
  if (password.length < 6 || new TextEncoder().encode(password).length > 72) {
    return NextResponse.json({ error: 'Le mot de passe doit comporter au moins 6 caractères et au plus 72 octets.' }, { status: 400 })
  }

  const invalidLink = () => NextResponse.json({ error: 'Lien de réinitialisation invalide ou expiré.' }, { status: 400 })
  if (!UUID_PATTERN.test(token)) return invalidLink()

  try {
    const supabase = createAdminClient()
    if (!supabase) {
      return NextResponse.json({ error: 'Base de données indisponible.' }, { status: 503 })
    }
    const { data: applied, error } = await supabase.rpc('consume_password_reset', {
      p_token: token,
      p_password_hash: await hashPassword(password),
    })

    if (error || typeof applied !== 'boolean') throw new Error('Password reset RPC failed')
    if (!applied) return invalidLink()

    return NextResponse.json({ message: 'Mot de passe mis à jour avec succès. Tu peux maintenant te connecter.' })
  } catch {
    console.error('Échec de la réinitialisation du mot de passe.')
    return NextResponse.json({ error: 'Erreur lors de la réinitialisation du mot de passe.' }, { status: 500 })
  }
}
