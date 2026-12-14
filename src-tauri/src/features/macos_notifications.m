#import <AppKit/AppKit.h>
#import <AudioToolbox/AudioToolbox.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <UserNotifications/UserNotifications.h>
#include <stdint.h>

typedef void (*GChatNotificationClick)(uint32_t);
typedef void (*GChatNotificationResult)(int32_t);
typedef void (*GChatSettingsResult)(uintptr_t, int32_t);

static NSString *const ToneName = @"Swag GChat Client Alert.caf";

static NSURL *ToneURL(void) {
    NSURL *library = [NSFileManager.defaultManager URLsForDirectory:NSLibraryDirectory
                                                         inDomains:NSUserDomainMask].firstObject;
    return [[library URLByAppendingPathComponent:@"Sounds" isDirectory:YES]
                     URLByAppendingPathComponent:ToneName];
}

static BOOL HasCustomTone(void) {
    return [NSFileManager.defaultManager isReadableFileAtPath:ToneURL().path];
}

@interface GChatNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) GChatNotificationClick clicked;
@end

@implementation GChatNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
               UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
 didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completion {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        NSNumber *messageID = response.notification.request.content.userInfo[@"id"];
        if (messageID && self.clicked) self.clicked(messageID.unsignedIntValue);
    }
    completion();
}
@end

static int32_t NotificationStatus(UNNotificationSettings *settings) {
    if (settings.authorizationStatus == UNAuthorizationStatusDenied) return 1;
    if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) return 6;
    if (settings.alertSetting != UNNotificationSettingEnabled ||
        settings.alertStyle == UNAlertStyleNone) return 2;
    if (settings.soundSetting != UNNotificationSettingEnabled) return 7;
    return 0;
}

void gchat_configure_notifications(GChatNotificationClick clicked) {
    static GChatNotificationDelegate *delegate;
    if (!delegate) delegate = [GChatNotificationDelegate new];
    delegate.clicked = clicked;
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

void gchat_post_notification(uint32_t id, const char *title, const char *body, GChatNotificationResult finished) {
    NSString *notificationTitle = [NSString stringWithUTF8String:title];
    NSString *notificationBody = [NSString stringWithUTF8String:body];
    dispatch_async(dispatch_get_main_queue(), ^{
        static NSMutableArray<void (^)(BOOL)> *waiting;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;

        void (^submit)(BOOL) = ^(BOOL authorized) {
            if (!authorized) {
                finished(1);
                return;
            }
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = notificationTitle;
            content.body = notificationBody;
            content.userInfo = @{@"id": @(id)};
            content.sound = HasCustomTone() ? [UNNotificationSound soundNamed:ToneName]
                                            : UNNotificationSound.defaultSound;
            UNNotificationRequest *request =
                [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                                    content:content trigger:nil];
            [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request
                withCompletionHandler:^(NSError *error) {
                finished(error ? 3 : 0);
                if (!error && id == 0) {
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                        [UNUserNotificationCenter.currentNotificationCenter getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *items) {
                            for (UNNotification *item in items) {
                                if ([item.request.identifier isEqualToString:request.identifier]) {
                                    finished(4);
                                    return;
                                }
                            }
                            finished(5);
                        }];
                    });
                }
            }];
        };

        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            dispatch_async(dispatch_get_main_queue(), ^{
                int32_t status = NotificationStatus(settings);
                if (status != 6) {
                    if (status == 2 || status == 7) finished(status);
                    submit(status != 1);
                    return;
                }
                if (waiting) {
                    [waiting addObject:submit];
                    return;
                }
                waiting = [NSMutableArray arrayWithObject:submit];
                [UNUserNotificationCenter.currentNotificationCenter
                    requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                    completionHandler:^(BOOL granted, NSError *error) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        NSArray<void (^)(BOOL)> *pending = waiting;
                        waiting = nil;
                        for (void (^post)(BOOL) in pending) post(granted && !error);
                    });
                }];
            });
        }];
    });
}

// Convert once so the notification server gets a short PCM CAF regardless of
// the encoding used in the original WAV or AIFF. The replacement is atomic.
static BOOL SaveTone(NSURL *source) {
    ExtAudioFileRef input = NULL;
    if (ExtAudioFileOpenURL((__bridge CFURLRef)source, &input) != noErr) return NO;
    AudioStreamBasicDescription sourceFormat = {0};
    SInt64 frames = 0;
    UInt32 formatSize = sizeof(sourceFormat);
    UInt32 lengthSize = sizeof(frames);
    BOOL valid = ExtAudioFileGetProperty(input, kExtAudioFileProperty_FileDataFormat,
                                       &formatSize, &sourceFormat) == noErr &&
                 ExtAudioFileGetProperty(input, kExtAudioFileProperty_FileLengthFrames,
                                        &lengthSize, &frames) == noErr &&
                 frames > 0 && sourceFormat.mSampleRate >= 8000 &&
                 sourceFormat.mSampleRate <= 192000 &&
                 frames < 30 * sourceFormat.mSampleRate &&
                 sourceFormat.mChannelsPerFrame >= 1 && sourceFormat.mChannelsPerFrame <= 2;
    NSURL *destination = ToneURL();
    NSURL *directory = destination.URLByDeletingLastPathComponent;
    NSFileManager *files = NSFileManager.defaultManager;
    if (!valid || ![files createDirectoryAtURL:directory withIntermediateDirectories:YES
                                     attributes:nil error:nil]) {
        ExtAudioFileDispose(input);
        return NO;
    }

    UInt32 channels = sourceFormat.mChannelsPerFrame;
    AudioStreamBasicDescription pcm = {
        .mSampleRate = sourceFormat.mSampleRate,
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        .mBytesPerPacket = channels * 2,
        .mFramesPerPacket = 1,
        .mBytesPerFrame = channels * 2,
        .mChannelsPerFrame = channels,
        .mBitsPerChannel = 16,
    };
    NSURL *temp = [directory URLByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingPathExtension:@"caf"]];
    ExtAudioFileRef output = NULL;
    OSStatus status = ExtAudioFileSetProperty(input, kExtAudioFileProperty_ClientDataFormat,
                                              sizeof(pcm), &pcm);
    if (status == noErr) {
        status = ExtAudioFileCreateWithURL((__bridge CFURLRef)temp, kAudioFileCAFType,
                                          &pcm, NULL, 0, &output);
    }
    int16_t samples[8192];
    SInt64 remaining = frames;
    while (status == noErr && remaining > 0) {
        UInt32 count = (UInt32)MIN(remaining, 4096);
        AudioBufferList buffer = {.mNumberBuffers = 1,
            .mBuffers = {{channels, count * pcm.mBytesPerFrame, samples}}};
        status = ExtAudioFileRead(input, &count, &buffer);
        if (status != noErr || count == 0) break;
        status = ExtAudioFileWrite(output, count, &buffer);
        remaining -= count;
    }
    ExtAudioFileDispose(input);
    BOOL complete = output && ExtAudioFileDispose(output) == noErr && status == noErr && remaining == 0;
    if (complete) {
        complete = rename(temp.fileSystemRepresentation, destination.fileSystemRepresentation) == 0;
    }
    [files removeItemAtURL:temp error:nil];
    return complete;
}

// These are local presets. The webview can request a slot but cannot supply a
// path or inspect the contents of the user's Application Support directory.
static NSString *const SelectedToneKey = @"SelectedNotificationTonePreset";

static NSArray<NSString *> *PresetFiles(void) {
    return @[@"messenger", @"tone-2", @"tone-3", @"gentle-chime",
             @"studio-tone-1", @"studio-tone-2"];
}

static NSURL *PresetURL(NSString *name) {
    NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                         inDomains:NSUserDomainMask].firstObject;
    NSURL *directory = [support URLByAppendingPathComponent:NSBundle.mainBundle.bundleIdentifier
                                                isDirectory:YES];
    directory = [directory URLByAppendingPathComponent:@"Notification Tones" isDirectory:YES];
    return [[directory URLByAppendingPathComponent:name] URLByAppendingPathExtension:@"caf"];
}

static int32_t SelectedTone(void) {
    if (!HasCustomTone()) return 0;
    NSInteger preset = [NSUserDefaults.standardUserDefaults integerForKey:SelectedToneKey];
    return preset >= 10 && preset < 10 + (NSInteger)PresetFiles().count ? (int32_t)preset : 1;
}

void gchat_notification_settings(int32_t action, uintptr_t context, GChatSettingsResult reply) {
    dispatch_async(dispatch_get_main_queue(), ^{
        // One picker at a time, with its path kept entirely in native code.
        static NSOpenPanel *picker;
        static BOOL importing;
        NSArray<NSString *> *presets = PresetFiles();
        if (action == 5) {
            int32_t available = 0;
            for (NSUInteger i = 0; i < presets.count; ++i) {
                if ([NSFileManager.defaultManager isReadableFileAtPath:PresetURL(presets[i]).path]) {
                    available |= 1 << i;
                }
            }
            reply(context, available);
            return;
        }
        BOOL selectingPreset = action >= 10 && action < 10 + (int32_t)presets.count;
        if ((action == 1 || action == 3 || selectingPreset) && (picker || importing)) {
            reply(context, -1);
            return;
        }
        void (^importTone)(NSURL *, int32_t) = ^(NSURL *source, int32_t selection) {
            importing = YES;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                BOOL saved = SaveTone(source);
                dispatch_async(dispatch_get_main_queue(), ^{
                    importing = NO;
                    if (saved) {
                        [NSUserDefaults.standardUserDefaults setInteger:selection forKey:SelectedToneKey];
                    }
                    reply(context, saved ? selection : -2);
                });
            });
        };
        if (selectingPreset) {
            importTone(PresetURL(presets[action - 10]), action);
            return;
        }
        if (action == 1) {
            picker = [NSOpenPanel openPanel];
            picker.allowedContentTypes = @[UTTypeWAV, UTTypeAIFF];
            picker.message = @"Choose a mono or stereo WAV or AIFF file under 30 seconds.";
            [picker beginWithCompletionHandler:^(NSModalResponse result) {
                NSURL *chosen = result == NSModalResponseOK ? picker.URL : nil;
                picker = nil;
                if (!chosen) {
                    reply(context, SelectedTone());
                    return;
                }
                importTone(chosen, 1);
            }];
            return;
        }
        if (action == 2) {
            SystemSoundID sound;
            if (HasCustomTone() &&
                AudioServicesCreateSystemSoundID((__bridge CFURLRef)ToneURL(), &sound) == noErr) {
                AudioServicesPlayAlertSoundWithCompletion(sound, ^{
                    AudioServicesDisposeSystemSoundID(sound);
                });
            } else {
                AudioServicesPlayAlertSound(kSystemSoundID_UserPreferredAlert);
            }
        }
        if (action == 3) {
            if (HasCustomTone() &&
                ![NSFileManager.defaultManager removeItemAtURL:ToneURL() error:nil]) {
                reply(context, -3);
                return;
            }
            [NSUserDefaults.standardUserDefaults removeObjectForKey:SelectedToneKey];
        }
        if (action == 4) {
            [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
                reply(context, NotificationStatus(settings));
            }];
            return;
        }
        reply(context, SelectedTone());
    });
}
