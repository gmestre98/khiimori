// Least-privilege service account for the Cloud Run service (PRD §6). The
// service runs as *this* identity (S6), not the default compute SA, and is
// granted only what it needs at runtime: read the S4 secrets and read/write
// objects in the S3 bucket. Bindings target the named resources — no
// project-wide or primitive (Owner/Editor) roles, and no key file is generated
// (Cloud Run uses the attached identity).

import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'
import {
  databaseUrlSecret,
  driveTokenKeySecret,
  e2eLoginSecret,
  mapsApiKeySecret,
  oauthClientSecret,
  sessionSecret,
} from './secrets'
import { mediaBucket } from './storage'
import { project } from './config'
import { translateApi } from './services'

const cfg = new pulumi.Config()

// account_id: 6–30 chars, lowercase letters/digits/hyphens. Config-driven.
const accountId = cfg.get('cloudRunServiceAccountId') ?? 'khiimori-run'

/** Dedicated runtime identity for the Cloud Run service (attached in S6). */
export const serviceAccount = new gcp.serviceaccount.Account('cloud-run', {
  accountId,
  displayName: 'Khiimori Cloud Run runtime',
  description: 'Least-privilege identity for the Cloud Run service (epic M01.4).',
})

const member = pulumi.interpolate`serviceAccount:${serviceAccount.email}`

// secretAccessor on each *specific* secret — never project-wide. Named per
// secret so the grants have stable resource addresses.
const secretsByName = {
  'database-url': databaseUrlSecret,
  'oauth-client-secret': oauthClientSecret,
  'maps-api-key': mapsApiKeySecret,
  'session-secret': sessionSecret,
  'e2e-login-secret': e2eLoginSecret,
  'drive-token-key': driveTokenKeySecret,
}
for (const [name, secret] of Object.entries(secretsByName)) {
  new gcp.secretmanager.SecretIamMember(`run-access-${name}`, {
    secretId: secret.id,
    role: 'roles/secretmanager.secretAccessor',
    member,
  })
}

// Object read/write/delete on the *specific* bucket only — objectUser is the
// least-privilege role for app object access (no bucket administration).
export const bucketAccess = new gcp.storage.BucketIAMMember('run-bucket-access', {
  bucket: mediaBucket.name,
  role: 'roles/storage.objectUser',
  member,
})

// Cloud Translation: the API translates journal text and People notes for
// reading in another language. cloudtranslate.user only allows translating
// (no glossaries, models or other admin), and it's project-level because the
// API has no narrower resource to grant on.
export const translateAccess = new gcp.projects.IAMMember(
  'run-translate',
  { project, role: 'roles/cloudtranslate.user', member },
  { dependsOn: [translateApi] },
)

// Self-impersonation: allow the runtime SA to sign blobs *as itself* via the
// IAM credentials API. Cloud Run has no exported private key, so generating
// V4 signed URLs for the private media bucket (journal photo display) relies on
// the SignBlob API, which requires serviceAccountTokenCreator on the SA itself.
// Scoped to this one SA — never project-wide.
export const signBlobAccess = new gcp.serviceaccount.IAMMember('run-sign-blob', {
  serviceAccountId: serviceAccount.name,
  role: 'roles/iam.serviceAccountTokenCreator',
  member,
})

/** SA email — exported for S6 to attach to the Cloud Run service. */
export const serviceAccountEmail = serviceAccount.email
