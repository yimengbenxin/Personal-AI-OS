package com.personalaios.glasses

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ClientWakeSettingsTest {
    private fun state(model: String) = JSONObject("""{"desired":7,"client_models":{"semantics":"committed_startup_snapshot","revision":7,"roles":[{"role":"client.glasses.wakeword","model_id":"$model","enabled":true}]}}""")
    @Test fun committedAuthoritySelectionReachesInstalledManifestResolver() {
        val selected = clientWakeModel(state("fixture-bundle"))!!
        val manifest = JSONObject("""{"id":"fixture-bundle","protocol":"sherpa_zipformer_kws_v1","files":["encoder","decoder","joiner","tokens","keywords"]}""")
        assertEquals(listOf("kws/encoder","kws/decoder","kws/joiner","kws/tokens","kws/keywords"), installedWakeFiles(manifest, selected))
        try { installedWakeFiles(manifest, clientWakeModel(state("uninstalled"))!!); fail("Unknown model accepted") }
        catch (_: IllegalArgumentException) {}
    }
    @Test fun missingDisabledOrWrongRevisionNeverChoosesCompiledDefault() {
        assertNull(clientWakeModel(JSONObject("""{"desired":7}""")))
        val disabled = state("fixture-bundle")
        disabled.getJSONObject("client_models").getJSONArray("roles").getJSONObject(0).put("enabled",false)
        assertNull(clientWakeModel(disabled))
        val stale = state("fixture-bundle"); stale.getJSONObject("client_models").put("revision",6)
        try { clientWakeModel(stale); fail("Mixed revision accepted") } catch (_: IllegalArgumentException) {}
    }
}

class ClientWakeCacheTest {
    private fun snapshot(enabled: Boolean = true) = JSONObject("""{"environment_id":"fixture","desired":7,"client_models":{"semantics":"committed_startup_snapshot","revision":7,"roles":[{"role":"client.glasses.wakeword","model_id":"fixture-bundle","enabled":$enabled}]}}""")
    @Test fun existingEnrollmentRecordKeepsOfflineChoiceAndClearsDisabledMissingAndRebound() {
        val disk = PreferenceDisk(); val enrollment = Enrollment(disk.preferences, PlainTestCipher)
        enrollment.seed(pair())
        enrollment.saveClientWakeSnapshot(snapshot(), "glasses-1")
        val restarted = Enrollment(disk.restart().preferences, PlainTestCipher)
        assertEquals("fixture-bundle", clientWakeModel(restarted.clientWakeSnapshot()!!))
        assertEquals("fixture", restarted.clientWakeSnapshot()!!.getString("environment_id"))
        enrollment.saveClientWakeSnapshot(snapshot(false), "glasses-1")
        assertNull(clientWakeModel(enrollment.clientWakeSnapshot()!!))
        enrollment.saveClientWakeSnapshot(JSONObject("""{"environment_id":"fixture","desired":8}"""), "glasses-1")
        assertNull(clientWakeModel(enrollment.clientWakeSnapshot()!!))
        enrollment.seed(pair(device = "other-device"))
        assertNull(enrollment.clientWakeSnapshot())
        try { enrollment.saveClientWakeSnapshot(snapshot(), "glasses-1"); fail("Old binding wrote new pairing") }
        catch (_: IllegalArgumentException) {}
        enrollment.seed(pair().put("user_id","other-owner"))
        try { enrollment.saveClientWakeSnapshot(snapshot(), "glasses-1", "owner-1"); fail("Old owner wrote new account pairing") }
        catch (_: IllegalArgumentException) {}
        enrollment.clearPairing(); assertNull(enrollment.clientWakeSnapshot())
    }
}
