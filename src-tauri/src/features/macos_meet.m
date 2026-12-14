#import <AppKit/AppKit.h>

typedef void (*GChatMeetResult)(uintptr_t, bool);

void gchat_launch_meet(const char *url, uintptr_t context, GChatMeetResult done) {
    NSURL *target = [NSURL URLWithString:[NSString stringWithUTF8String:url]];
    NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
    NSString *appID = @"kjgfgldnnfoeklkmfkjfagphfepbbdan";
    NSURL *shimURL = [workspace URLForApplicationWithBundleIdentifier:
                      [@"com.google.Chrome.app." stringByAppendingString:appID]];
    NSBundle *shim = shimURL ? [NSBundle bundleWithURL:shimURL] : nil;
    if (!target || ![[shim objectForInfoDictionaryKey:@"CrAppModeShortcutID"] isEqual:appID]) {
        done(context, false);
        return;
    }

    // Send a real URL-open event to Chrome's installed app shim. It forwards
    // URL events to its associated profile and applies the PWA launch policy.
    NSWorkspaceOpenConfiguration *configuration = [NSWorkspaceOpenConfiguration configuration];
    configuration.createsNewApplicationInstance = NO;
    [workspace openURLs:@[target] withApplicationAtURL:shimURL configuration:configuration
        completionHandler:^(NSRunningApplication *application, NSError *error) {
        done(context, application != nil && error == nil);
    }];
}
