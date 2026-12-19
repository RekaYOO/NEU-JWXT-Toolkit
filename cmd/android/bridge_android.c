#include <jni.h>
#include "_cgo_export.h"

static JavaVM *vm;
static jclass service;
static jmethodID allowed;

// Scheduler threads belong to Go. Attach them only while consulting Android.
int background_allowed(void) {
    JNIEnv *env = NULL;
    int status = (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
    if (status == JNI_EDETACHED) {
        if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return 0;
    } else if (status != JNI_OK) return 0;
    jboolean ok = (*env)->CallStaticBooleanMethod(env, service, allowed);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        ok = JNI_FALSE;
    }
    if (status == JNI_EDETACHED) (*vm)->DetachCurrentThread(vm);
    return ok;
}

JNIEXPORT jint JNICALL Java_io_github_rekayoo_neujwxt_local_LocalBackendService_startBackend(
    JNIEnv *env, jclass type, jstring files, jstring token, jstring version) {
    if (service == NULL) {
        if ((*env)->GetJavaVM(env, &vm) != JNI_OK) return 0;
        allowed = (*env)->GetStaticMethodID(env, type, "backgroundExecutionAllowed", "()Z");
        if (!allowed) return 0;
        service = (*env)->NewGlobalRef(env, type);
        if (!service) return 0;
    }
    const char *path = (*env)->GetStringUTFChars(env, files, NULL);
    if (!path) return 0;
    const char *key = (*env)->GetStringUTFChars(env, token, NULL);
    const char *name = key ? (*env)->GetStringUTFChars(env, version, NULL) : NULL;
    jint port = name ? startBackend((char *)path, (char *)key, (char *)name) : 0;
    if (name) (*env)->ReleaseStringUTFChars(env, version, name);
    if (key) (*env)->ReleaseStringUTFChars(env, token, key);
    (*env)->ReleaseStringUTFChars(env, files, path);
    return port;
}
