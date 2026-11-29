#import <Cocoa/Cocoa.h>
#import <Sparkle/Sparkle.h>
#include <node_api.h>

static SPUStandardUpdaterController *controller;

static napi_value Start(napi_env env, napi_callback_info info) {
    if (controller != nil) return NULL;

    BOOL autoCheck = YES;
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        bool value = true;
        if (napi_get_value_bool(env, args[0], &value) == napi_ok) autoCheck = value ? YES : NO;
    }

    SPUStandardUpdaterController *candidate = [[SPUStandardUpdaterController alloc]
        initWithStartingUpdater:NO updaterDelegate:nil userDriverDelegate:nil];
    NSError *error = nil;
    if (![candidate.updater startUpdater:&error]) {
        napi_throw_error(env, NULL, error.localizedDescription.UTF8String);
        return NULL;
    }

    controller = candidate;
    controller.updater.automaticallyChecksForUpdates = autoCheck;
    if (autoCheck) {
        [controller.updater checkForUpdatesInBackground];
    }
    return NULL;
}

static napi_value CheckForUpdates(napi_env env, napi_callback_info info) {
    [controller checkForUpdates:nil];
    return NULL;
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor methods[] = {
        { .utf8name = "start", .method = Start },
        { .utf8name = "checkForUpdates", .method = CheckForUpdates },
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(*methods), methods);
    return exports;
}
