package com.personalaios.glasses

import org.json.JSONObject

/** Committed configuration only; this projection never acknowledges runtime activation. */
internal fun clientWakeModel(state: JSONObject): String? {
    val projection = state.optJSONObject("client_models") ?: return null
    require(projection.getString("semantics") == "committed_startup_snapshot")
    require(projection.getLong("revision") == state.getLong("desired"))
    val roles = projection.getJSONArray("roles")
    val role = (0 until roles.length()).map { roles.getJSONObject(it) }
        .singleOrNull { it.getString("role") == "client.glasses.wakeword" } ?: return null
    return if (role.getBoolean("enabled")) role.getString("model_id") else null
}

internal fun installedWakeFiles(manifest: JSONObject, modelID: String): List<String> {
    require(manifest.getString("id") == modelID) { "Wake model is not installed: $modelID" }
    require(manifest.getString("protocol") == "sherpa_zipformer_kws_v1")
    val files = manifest.getJSONArray("files")
    require(files.length() == 5)
    return (0 until files.length()).map { "kws/" + files.getString(it) }
}
