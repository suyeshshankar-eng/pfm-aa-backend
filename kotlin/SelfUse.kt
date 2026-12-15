/*
 * Attested self-use PFM: Kotlin skeleton for Saafe's app. A port of reference-client/src/selfuse/
 * (attested.ts, evidence.ts, bundle.ts, hpke.ts). NOT COMPILED OR TESTED by Sahamati: it fixes the
 * shapes, names and order of checks; Saafe's team makes it build and then passes vectors/ (see
 * ../docs/saafe-pfm-app-integration.md section 9, work package A).
 *
 * Suggested libraries: kotlinx.serialization (JSON), a JCS (RFC 8785) canonicaliser such as
 * java-json-canonicalization, Nimbus JOSE+JWT (ES256 JWS), Tink (HPKE: DHKEM X25519-HKDF-SHA256,
 * HKDF-SHA256, ChaCha20-Poly1305), OkHttp or Ktor.
 */
package in.saafe.pfm.selfuse

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

const val SELF_USE_PURPOSE_CODE = "102"           // CT019 "Self Use Financial Information"
const val AIRLOCK_SUITE = "HPKE-base/X25519-HKDF-SHA256/HKDF-SHA256/ChaCha20Poly1305"
const val APPROVED_LIST_SCHEMA = "airlock.approved.v1"
const val APPROVED_JWS_TYP = "airlock-approved+jwt"
const val BUNDLE_SCHEMA = "airlock.attestation.v1"

fun replyInfo(runId: String, manifestDigest: String) = "airlock.reply.v1|$runId|$manifestDigest"

/** RFC 8037 OKP JWK. */
data class OkpJwk(val kty: String, val crv: String, val x: String)

/** Airlock's session bundle. Keep the original JsonObject too: the nonce is over it exactly as received. */
data class SelfUseBundle(
    val runId: String, val manifestDigest: String, val environment: String,
    val encKey: OkpJwk, val sigKey: OkpJwk, val fiDhKey: OkpJwk,
    val fiKeyNonce: String, val fiKeyExpiry: String, val deviceKeyJkt: String, val replyKey: OkpJwk,
    val raw: JsonObject,
)

data class Attestation(val mode: String, val token: String)
data class SessionOffer(val sessionId: String, val bundle: SelfUseBundle, val attestation: Attestation)
data class Envelope(val suite: String, val enc: String, val ct: String)   // enc and ct: base64url

data class AccessRecord(
    val runId: String, val at: String, val ukiDigest: String, val agentManifestDigest: String,
    val consentId: String, val receipts: List<Receipt>,
) { data class Receipt(val type: String, val at: String?) }

/** Step 5 outcomes. The names are the ones in vectors/03-session-refused.json. */
enum class AttestationFailure(val wire: String) {
    BUNDLE("bundle"), REPLY_KEY("reply-key"), FETCH_KEY_EXPIRED("fetch-key-expired"), EVIDENCE("evidence"),
    NONCE_MISMATCH("nonce-mismatch"), DEBUG_BUILD("debug-build"), AGENT_MISMATCH("agent-mismatch"),
    LIST_SIGNATURE("list-signature"), IMAGE_NOT_APPROVED("image-not-approved"),
}
class AttestationException(val failure: AttestationFailure, detail: String? = null) : Exception(detail ?: failure.wire)
class DeclinedException : Exception("the customer did not confirm")
class ReplyException(val code: String) : Exception(code)   // envelope | open | shape

data class P256PublicJwk(val kty: String, val crv: String, val x: String, val y: String)
data class TrustRoots(val listSigner: P256PublicJwk, val hardware: Any?)

/** What the hardware evidence says once verified. Section 3.4 of the guide. */
data class Measurements(val nonce: String, val ukiDigest: String, val agentManifestDigest: String, val debug: Boolean, val platform: String?)

/** vTPM quote -> cloud root, TDX quote -> Intel root, event log replayed to the measurements, nonce from the quote. */
interface EvidenceVerifier {
    val name: String
    suspend fun verify(attestation: Attestation, roots: TrustRoots): Measurements
}

/** SKIP_POC is PoC only: no hardware evidence check, sandbox bundles only (vectors/07). Choose it from a build-time flag (for example a BuildConfig field that is false in release), never from a setting or stored config. */
enum class HardwareCheck { VERIFY, SKIP_POC }

data class AttestationPolicy(
    val roots: TrustRoots,
    val approvedListJws: String,          // GET /.well-known/airlock-approved.json -> jws
    val verifier: EvidenceVerifier,
    val requireNonDebug: Boolean,         // true in production
    val hardwareCheck: HardwareCheck = HardwareCheck.VERIFY,
    val nowMs: () -> Long = System::currentTimeMillis,
)

data class VerifiedAttestation(
    val runId: String, val environment: String, val ukiDigest: String, val nodeImage: String,
    val agentManifestDigest: String, val platform: String?, val debug: Boolean,
    val deviceKeyJkt: String, val fetchKeyExpiresAt: String, val verifier: String, val nonce: String,
    val hardwareVerified: Boolean = true,   // false under SKIP_POC: show the customer "NOT VERIFIED"
)

/** Saafe's backend session API (spec/session-api.openapi.yaml). All calls outbound from the phone. */
interface EnclaveClient {
    suspend fun openSession(replyKey: OkpJwk): SessionOffer
    /** Posts {consentId, binding}, then polls output until 200. Returns the sealed envelope, unopened. */
    suspend fun handIn(sessionId: String, consentId: String, binding: String): Envelope
    suspend fun accessRecord(sessionId: String): AccessRecord?
}

/** Saafe's AA, steps 7 and 8. */
interface SelfUseAa {
    /** Existing self-use consent flow, purpose 102, DataLife at most 7 days. Returns once the customer approved. */
    suspend fun createConsent(purposeCode: String): String
    /** Pass the bundle and attestation exactly as verified at step 5. Returns the binding (compact JWS). */
    suspend fun bind(consentId: String, bundle: SelfUseBundle, attestation: Attestation): String
}

/** Device keys: the session reply key is X25519 (Tink in the app sandbox unless Keystore is verified to hold one). */
interface SessionKeys {
    fun replyKeyJwk(): OkpJwk
    /** HPKE base-mode open with the session private key. Throws on a wrong key, run id or digest. */
    fun hpkeOpen(envelope: Envelope, info: String): ByteArray
}

class AttestedSelfUse(
    private val keys: SessionKeys,
    private val enclave: EnclaveClient,
    private val aa: SelfUseAa,
    private val policy: AttestationPolicy,
    private val confirm: suspend (VerifiedAttestation) -> Boolean,    // step 6
    private val verify: suspend (Attestation, SelfUseBundle, OkpJwk, AttestationPolicy) -> VerifiedAttestation, // = verifyAttestation below
) {
    /** One access, steps 2 to 14. Nothing is asked of the AA before `confirm` returns true. */
    suspend fun run(): Result {
        val replyKey = keys.replyKeyJwk()
        val offer = enclave.openSession(replyKey)                                   // 2-4
        val verified = verify(offer.attestation, offer.bundle, replyKey, policy)    // 5 (throws AttestationException)
        if (!confirm(verified)) throw DeclinedException()                           // 6
        val consentId = aa.createConsent(SELF_USE_PURPOSE_CODE)                     // 7
        require(consentId.isNotEmpty()) { "AA returned no consent id" }
        val binding = aa.bind(consentId, offer.bundle, offer.attestation)           // 8: the bundle as verified, unchanged
        val sealed = enclave.handIn(offer.sessionId, consentId, binding)            // 9-13
        val answer = openSealedReply(sealed, verified.runId, verified.agentManifestDigest) // 14
        val record = runCatching { enclave.accessRecord(offer.sessionId) }.getOrNull()
        return Result(answer, sealed, verified, consentId, record)
    }

    fun openSealedReply(sealed: Envelope, runId: String, manifestDigest: String): JsonElement {
        if (sealed.suite != AIRLOCK_SUITE) throw ReplyException("envelope")
        val plain = try { keys.hpkeOpen(sealed, replyInfo(runId, manifestDigest)) } catch (e: Exception) { throw ReplyException("open") }
        return try { kotlinx.serialization.json.Json.parseToJsonElement(String(plain, Charsets.UTF_8)) } catch (e: Exception) { throw ReplyException("shape") }
    }

    data class Result(val answer: JsonElement, val sealed: Envelope, val verified: VerifiedAttestation, val consentId: String, val accessRecord: AccessRecord?)
}

/**
 * Step 5, in this order (each failure is a name in AttestationFailure):
 *  1 bundle well formed (all four self-use fields)            BUNDLE
 *  2 bundle.replyKey.x == device reply key                    REPLY_KEY
 *  3 fiKeyExpiry > now                                        FETCH_KEY_EXPIRED
 *  4 verifier.verify(attestation, roots)                      EVIDENCE   (any throw)
 *  5 measurements.nonce == hex(SHA-256(JCS(bundle.raw)))      NONCE_MISMATCH
 *  6 requireNonDebug && measurements.debug                    DEBUG_BUILD
 *  7 measurements.agentManifestDigest == bundle.manifestDigest AGENT_MISMATCH
 *  8 approved list JWS: ES256 under roots.listSigner, typ APPROVED_JWS_TYP, schema APPROVED_LIST_SCHEMA   LIST_SIGNATURE
 *  9 (measurements.ukiDigest, measurements.agentManifestDigest) is a pair on the list   IMAGE_NOT_APPROVED
 * Prove it with vectors/02, 03 and 04.
 *
 * Under HardwareCheck.SKIP_POC (PoC only): run steps 1 to 3, require bundle.environment == "sandbox"
 * (else EVIDENCE), skip 4 to 9, and return hardwareVerified = false. Vector 07.
 */
@Suppress("UNUSED_PARAMETER")
suspend fun verifyAttestation(attestation: Attestation, bundle: SelfUseBundle, deviceReplyKey: OkpJwk, policy: AttestationPolicy): VerifiedAttestation =
    TODO("port reference-client/src/selfuse/evidence.ts verifyAttestation")

/** hex(SHA-256(JCS(bundle.raw))), lowercase. vectors/01. */
fun bundleNonce(bundle: SelfUseBundle): String = TODO("JCS + SHA-256 + lowercase hex")
