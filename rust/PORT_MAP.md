# Port map: lingua

19 of 212 units have a Rust port; no original changed since it was recorded.

| Stage | Done | Progress |
| --- | ---: | --- |
| Ported | 19 of 212 units | `██░░░░░░░░░░░░░░░░░░` 9% |
| Recorded | 19 of 19 ports | `████████████████████` 100% |
| Matching the original | 8 of 19 ports | `████████░░░░░░░░░░░░` 42% |
| Gate passed | 8 of 19 ports | `████████░░░░░░░░░░░░` 42% |
| Switched on | 0 of 19 ports | `░░░░░░░░░░░░░░░░░░░░` 0% |

**Next:** `src/cli/helpCatalog.ts` (recorded): diff it with `rust-anything diff rust/helpcatalog-rs`. 18 more ports have a next step in the table below.

## Ports

| Unit | Crate | Status | Cases | Last diff | Last gate | Next step |
| --- | --- | --- | ---: | ---: | --- | --- |
| [`src/cli/helpCatalog.ts`](../src/cli/helpCatalog.ts) | [`rust/helpcatalog-rs`](../rust/helpcatalog-rs) | recorded | 1 | 1/1 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/helpcatalog-rs` |
| [`src/shared/capsuleVerification.ts`](../src/shared/capsuleVerification.ts) | [`rust/capsuleverification-rs`](../rust/capsuleverification-rs) | recorded | 411 | 411/411 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/capsuleverification-rs` |
| [`src/shared/contentHash.ts`](../src/shared/contentHash.ts) | [`rust/contenthash-rs`](../rust/contenthash-rs) | gate passed | 230 | 230/230 | passed | switch it on with `rust-anything enable rust/contenthash-rs` |
| [`src/shared/envVarScopes.ts`](../src/shared/envVarScopes.ts) | [`rust/envvarscopes-rs`](../rust/envvarscopes-rs) | recorded | 929 | 929/929 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/envvarscopes-rs` |
| [`src/shared/httpSensitiveHeaders.ts`](../src/shared/httpSensitiveHeaders.ts) | [`rust/httpsensitiveheaders-rs`](../rust/httpsensitiveheaders-rs) | gate passed | 50 | 50/50 | passed | switch it on with `rust-anything enable rust/httpsensitiveheaders-rs` |
| [`src/shared/httpWorkspaceHeaders.ts`](../src/shared/httpWorkspaceHeaders.ts) | [`rust/httpworkspaceheaders-rs`](../rust/httpworkspaceheaders-rs) | recorded | 1468 | 1468/1468 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/httpworkspaceheaders-rs` |
| [`src/shared/httpWorkspaceQuery.ts`](../src/shared/httpWorkspaceQuery.ts) | [`rust/httpworkspacequery-rs`](../rust/httpworkspacequery-rs) | gate passed | 804 | 804/804 | passed | switch it on with `rust-anything enable rust/httpworkspacequery-rs` |
| [`src/shared/networkPolicy.ts`](../src/shared/networkPolicy.ts) | [`rust/networkpolicy-rs`](../rust/networkpolicy-rs) | gate passed | 288 | 288/288 | passed | switch it on with `rust-anything enable rust/networkpolicy-rs` |
| [`src/shared/redaction.ts`](../src/shared/redaction.ts) | [`rust/redaction-rs`](../rust/redaction-rs) | gate passed | 678 | 678/678 | passed | switch it on with `rust-anything enable rust/redaction-rs` |
| [`src/shared/reproPolicy.ts`](../src/shared/reproPolicy.ts) | [`rust/repropolicy-rs`](../rust/repropolicy-rs) | recorded | 1776 | 1776/1776 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/repropolicy-rs` |
| [`src/shared/runCapsule.ts`](../src/shared/runCapsule.ts) | [`rust/runcapsule-rs`](../rust/runcapsule-rs) | recorded | 758 | 758/758 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/runcapsule-rs` |
| [`src/shared/rustEdition.ts`](../src/shared/rustEdition.ts) | [`rust/rustedition-rs`](../rust/rustedition-rs) | recorded | 252 | 252/252 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/rustedition-rs` |
| [`src/shared/sensitiveQueryParam.ts`](../src/shared/sensitiveQueryParam.ts) | [`rust/sensitivequeryparam-rs`](../rust/sensitivequeryparam-rs) | recorded | 257 | 257/257 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/sensitivequeryparam-rs` |
| [`src/shared/utf8.ts`](../src/shared/utf8.ts) | [`rust/utf8-rs`](../rust/utf8-rs) | gate passed | 931 | 931/931 | passed | switch it on with `rust-anything enable rust/utf8-rs` |
| [`src/shared/utilities/cronPhrase.ts`](../src/shared/utilities/cronPhrase.ts) | [`rust/cronphrase-rs`](../rust/cronphrase-rs) | recorded | 590 | 590/590 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/cronphrase-rs` |
| [`src/shared/utilities/qrCapacity.ts`](../src/shared/utilities/qrCapacity.ts) | [`rust/qrcapacity-rs`](../rust/qrcapacity-rs) | gate passed | 434 | 434/434 | passed | switch it on with `rust-anything enable rust/qrcapacity-rs` |
| [`src/shared/utilities/stringInspect.ts`](../src/shared/utilities/stringInspect.ts) | [`rust/stringinspect-rs`](../rust/stringinspect-rs) | gate passed | 438 | 438/438 | passed | switch it on with `rust-anything enable rust/stringinspect-rs` |
| [`src/shared/utilities/urlComponent.ts`](../src/shared/utilities/urlComponent.ts) | [`rust/urlcomponent-rs`](../rust/urlcomponent-rs) | recorded | 530 | 530/530 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/urlcomponent-rs` |
| [`src/shared/windowsCmdShim.ts`](../src/shared/windowsCmdShim.ts) | [`rust/windowscmdshim-rs`](../rust/windowscmdshim-rs) | recorded | 609 | 609/609 (previous port) | passed (previous port) | diff it with `rust-anything diff rust/windowscmdshim-rs` |

## Whole app

| Glue | Runs |
| --- | --- |
| `rust/app/src/units/envvarscopes.rs` | Rust only |
| `rust/app/src/units/helpcatalog.rs` | Rust only |
| `rust/app/src/units/httpworkspaceheaders.rs` | Rust only |
| `rust/app/src/units/repropolicy.rs` | Rust only |
| `rust/app/src/units/runcapsule.rs` | Rust only |
| `rust/app/src/units/sensitivequeryparam.rs` | Rust only |
| `rust/app/src/units/urlcomponent.rs` | Rust only |

## Not ported yet

In the order `analyze` suggests.

| Unit | Status | Lines | Exports | Readiness |
| --- | --- | ---: | ---: | ---: |
| [`update-server/src/version.ts`](../update-server/src/version.ts) | ready | 19 | 2 | 100 |
| [`src/shared/nodeSourceMode.ts`](../src/shared/nodeSourceMode.ts) | ready | 67 | 2 | 98 |
| [`src/shared/changelog.ts`](../src/shared/changelog.ts) | ready | 99 | 2 | 97 |
| [`src/shared/deepLinks.ts`](../src/shared/deepLinks.ts) | ready | 102 | 3 | 100 |
| [`src/shared/errorExplainer.ts`](../src/shared/errorExplainer.ts) | ready | 219 | 2 | 94 |
| [`src/shared/errorStack.ts`](../src/shared/errorStack.ts) | ready | 140 | 3 | 91 |
| [`src/shared/httpPersistedSecrets.ts`](../src/shared/httpPersistedSecrets.ts) | ready | 78 | 4 | 100 |
| [`src/shared/python/`](../src/shared/python/) | caution | 59 | 4 | 100 |
| [`src/shared/httpChain.ts`](../src/shared/httpChain.ts) | ready | 128 | 10 | 90 |
| [`src/shared/cloudSync.ts`](../src/shared/cloudSync.ts) | caution | 100 | 3 | 92 |
| [`src/shared/httpPipeline.ts`](../src/shared/httpPipeline.ts) | ready | 116 | 2 | 100 |
| [`src/shared/httpWorkspaceAssertions.ts`](../src/shared/httpWorkspaceAssertions.ts) | ready | 78 | 3 | 100 |
| [`src/shared/sqlImportPlan.ts`](../src/shared/sqlImportPlan.ts) | ready | 103 | 4 | 100 |
| [`src/shared/httpWorkspaceCaptures.ts`](../src/shared/httpWorkspaceCaptures.ts) | ready | 84 | 5 | 93 |
| [`src/shared/i18n/`](../src/shared/i18n/) | caution | 75 | 3 | 98 |
| [`src/shared/sqlHistory.ts`](../src/shared/sqlHistory.ts) | ready | 63 | 3 | 100 |
| [`license-server/src/index.ts`](../license-server/src/index.ts) | caution | 92 | 1 | 100 |
| [`src/shared/httpCodegen.ts`](../src/shared/httpCodegen.ts) | caution | 132 | 2 | 100 |
| [`src/shared/httpWorkspaceCurl.ts`](../src/shared/httpWorkspaceCurl.ts) | caution | 45 | 1 | 100 |
| [`src/shared/runPolicy.ts`](../src/shared/runPolicy.ts) | caution | 35 | 4 | 100 |
| [`src/shared/sourcePosition.ts`](../src/shared/sourcePosition.ts) | ready | 30 | 1 | 100 |
| [`src/shared/utilityPipelineTemplates.ts`](../src/shared/utilityPipelineTemplates.ts) | caution | 141 | 2 | 100 |
| [`src/shared/languageSupport.ts`](../src/shared/languageSupport.ts) | caution | 280 | 2 | 98 |
| [`src/shared/runtimeAssets.ts`](../src/shared/runtimeAssets.ts) | ready | 68 | 0 | 100 |
| [`src/shared/runtimeTimeoutPresets.ts`](../src/shared/runtimeTimeoutPresets.ts) | caution | 74 | 5 | 100 |
| [`src/renderer/data/projectTemplates/`](../src/renderer/data/projectTemplates/) | ready | 510 | 0 | 96 |
| [`src/shared/appInfo.ts`](../src/shared/appInfo.ts) | ready | 86 | 5 | 96 |
| [`src/shared/capsuleRegressionSuite.ts`](../src/shared/capsuleRegressionSuite.ts) | ready | 74 | 3 | 93 |
| [`src/shared/projectTemplate.ts`](../src/shared/projectTemplate.ts) | ready | 129 | 2 | 90 |
| [`src/shared/sqlDialect.ts`](../src/shared/sqlDialect.ts) | caution | 107 | 1 | 96 |
| [`src/shared/telemetry.ts`](../src/shared/telemetry.ts) | ready | 67 | 0 | 100 |
| [`src/shared/utilityPipelineJs.ts`](../src/shared/utilityPipelineJs.ts) | caution | 130 | 1 | 97 |
| [`src/shared/capsuleHtmlExport.ts`](../src/shared/capsuleHtmlExport.ts) | ready | 318 | 2 | 93 |
| [`src/shared/entitlements.ts`](../src/shared/entitlements.ts) | caution | 53 | 9 | 100 |
| [`src/shared/lspNavigation.ts`](../src/shared/lspNavigation.ts) | ready | 53 | 2 | 100 |
| [`src/shared/notebookDocument.ts`](../src/shared/notebookDocument.ts) | ready | 90 | 2 | 89 |
| [`src/shared/projectTests.ts`](../src/shared/projectTests.ts) | ready | 111 | 5 | 95 |
| [`src/shared/richOutputBudget.ts`](../src/shared/richOutputBudget.ts) | ready | 53 | 2 | 100 |
| [`update-server/src/github.ts`](../update-server/src/github.ts) | ready | 113 | 4 | 94 |
| [`src/shared/httpWorkspacePersistence.ts`](../src/shared/httpWorkspacePersistence.ts) | ready | 444 | 3 | 84 |
| [`src/shared/licenseFlowRequests.ts`](../src/shared/licenseFlowRequests.ts) | ready | 186 | 4 | 93 |
| [`src/shared/timeline.ts`](../src/shared/timeline.ts) | ready | 97 | 4 | 88 |
| [`src/shared/browserPreviewRefresh.ts`](../src/shared/browserPreviewRefresh.ts) | caution | 43 | 4 | 100 |
| [`src/shared/developerUtilityIds.ts`](../src/shared/developerUtilityIds.ts) | caution | 39 | 1 | 100 |
| [`src/shared/httpSnapshot.ts`](../src/shared/httpSnapshot.ts) | ready | 194 | 5 | 75 |
| [`src/shared/lessonRunner.ts`](../src/shared/lessonRunner.ts) | caution | 295 | 4 | 87 |
| [`src/shared/licenseServerProtocol.ts`](../src/shared/licenseServerProtocol.ts) | caution | 40 | 2 | 100 |
| [`src/shared/richDisplay.ts`](../src/shared/richDisplay.ts) | ready | 96 | 4 | 90 |
| [`src/shared/safeMode.ts`](../src/shared/safeMode.ts) | ready | 38 | 4 | 100 |
| [`src/shared/universalFileDrop.ts`](../src/shared/universalFileDrop.ts) | ready | 43 | 1 | 100 |
| [`src/shared/capsuleRuntime.ts`](../src/shared/capsuleRuntime.ts) | caution | 33 | 2 | 100 |
| [`src/shared/lessonPack.ts`](../src/shared/lessonPack.ts) | ready | 201 | 3 | 85 |
| [`src/shared/localMcp.ts`](../src/shared/localMcp.ts) | ready | 46 | 0 | 97 |
| [`src/shared/plans.ts`](../src/shared/plans.ts) | ready | 37 | 2 | 98 |
| [`src/shared/projectBundle.ts`](../src/shared/projectBundle.ts) | ready | 366 | 3 | 82 |
| [`src/shared/reproReceipt.ts`](../src/shared/reproReceipt.ts) | caution | 368 | 3 | 86 |
| [`src/shared/runtimeModes.ts`](../src/shared/runtimeModes.ts) | ready | 51 | 9 | 95 |
| [`src/shared/sqlCopyToLocal.ts`](../src/shared/sqlCopyToLocal.ts) | ready | 142 | 10 | 79 |
| [`src/shared/sqlLocal.ts`](../src/shared/sqlLocal.ts) | ready | 67 | 2 | 90 |
| [`src/shared/sqlRowEdits.ts`](../src/shared/sqlRowEdits.ts) | ready | 202 | 11 | 72 |
| [`src/shared/sqlRunGuard.ts`](../src/shared/sqlRunGuard.ts) | caution | 28 | 2 | 100 |
| [`src/shared/sqlTypeNames.ts`](../src/shared/sqlTypeNames.ts) | ready | 92 | 2 | 80 |
| [`src/shared/universalFileDropKinds.ts`](../src/shared/universalFileDropKinds.ts) | ready | 31 | 2 | 100 |
| [`src/renderer/lint/`](../src/renderer/lint/) | ready | 306 | 5 | 80 |
| [`src/shared/httpSqlPayload.ts`](../src/shared/httpSqlPayload.ts) | ready | 231 | 3 | 79 |
| [`src/shared/languagePacks.ts`](../src/shared/languagePacks.ts) | ready | 496 | 8 | 83 |
| [`src/shared/sqlSampleTable.ts`](../src/shared/sqlSampleTable.ts) | caution | 27 | 1 | 100 |
| [`src/shared/globalQuickLauncher.ts`](../src/shared/globalQuickLauncher.ts) | caution | 36 | 2 | 94 |
| [`src/shared/httpJsTab.ts`](../src/shared/httpJsTab.ts) | caution | 115 | 1 | 80 |
| [`src/shared/languageFamilies.ts`](../src/shared/languageFamilies.ts) | ready | 19 | 2 | 99 |
| [`src/shared/projectTestOutput.ts`](../src/shared/projectTestOutput.ts) | ready | 19 | 1 | 100 |
| [`src/shared/sqlExprBreakdown.ts`](../src/shared/sqlExprBreakdown.ts) | ready | 182 | 9 | 80 |
| [`src/shared/utilityPopout.ts`](../src/shared/utilityPopout.ts) | ready | 198 | 7 | 85 |
| [`src/shared/httpWorkspace.ts`](../src/shared/httpWorkspace.ts) | ready | 8 | 0 | 100 |
| [`src/shared/httpWorkspaceSchema.ts`](../src/shared/httpWorkspaceSchema.ts) | ready | 215 | 3 | 81 |
| [`src/shared/recipeLanguages.ts`](../src/shared/recipeLanguages.ts) | caution | 11 | 1 | 100 |
| [`src/shared/runnerLimits.ts`](../src/shared/runnerLimits.ts) | ready | 7 | 0 | 100 |
| [`src/shared/secretVault.ts`](../src/shared/secretVault.ts) | ready | 44 | 4 | 81 |
| [`src/shared/sqlDb.ts`](../src/shared/sqlDb.ts) | ready | 238 | 2 | 81 |
| [`src/shared/sqlMountedPaths.ts`](../src/shared/sqlMountedPaths.ts) | ready | 445 | 1 | 67 |
| [`src/shared/sqlQuote.ts`](../src/shared/sqlQuote.ts) | caution | 10 | 2 | 100 |
| [`src/shared/truncateText.ts`](../src/shared/truncateText.ts) | ready | 6 | 1 | 100 |
| [`scripts/brand/`](../scripts/brand/) | ready | 345 | 13 | 67 |
| [`src/shared/desktopRendererOrigin.ts`](../src/shared/desktopRendererOrigin.ts) | ready | 3 | 0 | 100 |
| [`src/shared/richOutput.ts`](../src/shared/richOutput.ts) | ready | 437 | 14 | 71 |
| [`src/shared/scratchpadPackages.ts`](../src/shared/scratchpadPackages.ts) | ready | 75 | 3 | 82 |
| [`website/src/data/`](../website/src/data/) | ready | 30 | 2 | 92 |
| [`src/shared/documentWrite.ts`](../src/shared/documentWrite.ts) | caution | 21 | 1 | 93 |
| [`src/shared/scopeSnapshot.ts`](../src/shared/scopeSnapshot.ts) | ready | 285 | 3 | 76 |
| [`src/shared/sqlChartSpec.ts`](../src/shared/sqlChartSpec.ts) | ready | 319 | 4 | 68 |
| [`update-server/src/index.ts`](../update-server/src/index.ts) | ready | 260 | 1 | 77 |
| [`src/shared/fs/`](../src/shared/fs/) | ready | 87 | 6 | 76 |
| [`src/shared/notebook.ts`](../src/shared/notebook.ts) | ready | 352 | 11 | 70 |
| [`src/shared/paletteIntent.ts`](../src/shared/paletteIntent.ts) | ready | 34 | 1 | 88 |
| [`src/shared/ipcContract.ts`](../src/shared/ipcContract.ts) | ready | 883 | 0 | 85 |
| [`src/shared/sharePayload.ts`](../src/shared/sharePayload.ts) | caution | 378 | 4 | 69 |
| [`src/shared/sqlCrossSource.ts`](../src/shared/sqlCrossSource.ts) | ready | 395 | 7 | 64 |
| [`src/shared/reproEnvelope.ts`](../src/shared/reproEnvelope.ts) | ready | 376 | 6 | 68 |
| [`src/renderer/data/recipes/`](../src/renderer/data/recipes/) | ready | 1033 | 2 | 81 |
| [`src/shared/capsuleWorkspace.ts`](../src/shared/capsuleWorkspace.ts) | ready | 353 | 8 | 65 |
| [`src/shared/license.ts`](../src/shared/license.ts) | ready | 287 | 6 | 65 |
| [`src/shared/sqlWorkspace.ts`](../src/shared/sqlWorkspace.ts) | ready | 348 | 11 | 62 |
| [`src/shared/utilityPipeline.ts`](../src/shared/utilityPipeline.ts) | ready | 426 | 8 | 65 |
| [`update-server/src/darwinAsset.ts`](../update-server/src/darwinAsset.ts) | ready | 22 | 1 | 98 |
| [`website/src/pages/`](../website/src/pages/) | keep | 12 | 1 | 100 |
| [`src/shared/nativeRuntimeTypes.ts`](../src/shared/nativeRuntimeTypes.ts) | ready | 91 | 0 | 96 |
| [`src/shared/sqlCtePreview.ts`](../src/shared/sqlCtePreview.ts) | ready | 298 | 7 | 59 |
| [`website/src/components/`](../website/src/components/) | keep | 0 | 0 | 100 |
| [`website/src/components/features/`](../website/src/components/features/) | keep | 0 | 0 | 100 |
| [`website/src/layouts/`](../website/src/layouts/) | keep | 6 | 0 | 100 |
| [`website/src/pages/cli/`](../website/src/pages/cli/) | keep | 0 | 0 | 100 |
| [`website/src/pages/compare/`](../website/src/pages/compare/) | keep | 0 | 0 | 100 |
| [`website/src/pages/docs/`](../website/src/pages/docs/) | keep | 0 | 0 | 100 |
| [`website/src/pages/es/`](../website/src/pages/es/) | keep | 0 | 0 | 100 |
| [`website/src/pages/es/cli/`](../website/src/pages/es/cli/) | keep | 0 | 0 | 100 |
| [`website/src/pages/es/compare/`](../website/src/pages/es/compare/) | keep | 0 | 0 | 100 |
| [`website/src/pages/es/docs/`](../website/src/pages/es/docs/) | keep | 0 | 0 | 100 |
| [`website/src/pages/es/migrate/`](../website/src/pages/es/migrate/) | keep | 0 | 0 | 100 |
| [`website/src/pages/migrate/`](../website/src/pages/migrate/) | keep | 0 | 0 | 100 |
| [`src/renderer/i18n/`](../src/renderer/i18n/) | ready | 305 | 9 | 62 |
| [`src/shared/gitIgnoreScope.ts`](../src/shared/gitIgnoreScope.ts) | caution | 27 | 1 | 92 |
| [`update-server/src/lib/`](../update-server/src/lib/) | ready | 217 | 8 | 63 |
| [`public/`](../public/) | ready | 115 | 0 | 77 |
| [`src/shared/ai/`](../src/shared/ai/) | ready | 503 | 15 | 59 |
| [`src/shared/sqlDriver.ts`](../src/shared/sqlDriver.ts) | caution | 153 | 8 | 58 |
| [`src/shared/httpEnvironment.ts`](../src/shared/httpEnvironment.ts) | caution | 421 | 23 | 47 |
| [`src/shared/profile/`](../src/shared/profile/) | ready | 246 | 3 | 83 |
| [`src/preload/`](../src/preload/) | caution | 518 | 3 | 74 |
| [`src/shared/debuggerExpressionErrors.ts`](../src/shared/debuggerExpressionErrors.ts) | caution | 76 | 6 | 89 |
| [`src/shared/filePickerTypes.ts`](../src/shared/filePickerTypes.ts) | ready | 45 | 0 | 96 |
| [`src/shared/liveRun.ts`](../src/shared/liveRun.ts) | ready | 98 | 4 | 84 |
| [`src/shared/projectBundleLimits.ts`](../src/shared/projectBundleLimits.ts) | ready | 62 | 3 | 92 |
| [`src/shared/gitTypes.ts`](../src/shared/gitTypes.ts) | ready | 42 | 0 | 96 |
| [`src/shared/projectTextSearchTypes.ts`](../src/shared/projectTextSearchTypes.ts) | ready | 25 | 0 | 99 |
| [`src/shared/sqlCompletionContext.ts`](../src/shared/sqlCompletionContext.ts) | caution | 551 | 7 | 42 |
| [`website/src/i18n/`](../website/src/i18n/) | caution | 1692 | 2 | 66 |
| [`src/renderer/types/`](../src/renderer/types/) | ready | 561 | 0 | 70 |
| [`src/shared/goDebugger.ts`](../src/shared/goDebugger.ts) | ready | 42 | 0 | 93 |
| [`src/shared/licenseServerTypes.ts`](../src/shared/licenseServerTypes.ts) | ready | 208 | 0 | 84 |
| [`src/shared/licenseSnapshot.ts`](../src/shared/licenseSnapshot.ts) | ready | 26 | 0 | 98 |
| [`src/shared/processTree.ts`](../src/shared/processTree.ts) | caution | 70 | 4 | 86 |
| [`src/shared/pythonDebugger.ts`](../src/shared/pythonDebugger.ts) | ready | 41 | 0 | 93 |
| [`src/shared/rustDebugger.ts`](../src/shared/rustDebugger.ts) | ready | 46 | 0 | 93 |
| [`src/shared/bootTelemetry.ts`](../src/shared/bootTelemetry.ts) | caution | 25 | 1 | 95 |
| [`src/shared/formatterTypes.ts`](../src/shared/formatterTypes.ts) | ready | 17 | 0 | 98 |
| [`src/shared/nativeToolchainEnvKeys.ts`](../src/shared/nativeToolchainEnvKeys.ts) | ready | 19 | 0 | 97 |
| [`src/shared/autoRunGating.ts`](../src/shared/autoRunGating.ts) | ready | 476 | 1 | 74 |
| [`src/shared/licensePublicKeyring.ts`](../src/shared/licensePublicKeyring.ts) | caution | 30 | 1 | 93 |
| [`src/shared/lspLauncherTypes.ts`](../src/shared/lspLauncherTypes.ts) | ready | 14 | 0 | 97 |
| [`src/shared/nativeDebugger.ts`](../src/shared/nativeDebugger.ts) | ready | 54 | 0 | 86 |
| [`src/shared/sqlResultRows.ts`](../src/shared/sqlResultRows.ts) | ready | 151 | 3 | 61 |
| [`src/shared/workflowMode.ts`](../src/shared/workflowMode.ts) | caution | 55 | 5 | 86 |
| [`src/shared/desktopSmoke.ts`](../src/shared/desktopSmoke.ts) | ready | 1 | 0 | 97 |
| [`src/shared/licenseRetention.ts`](../src/shared/licenseRetention.ts) | ready | 17 | 1 | 94 |
| [`src/shared/notebookDocumentFormat.ts`](../src/shared/notebookDocumentFormat.ts) | ready | 7 | 0 | 97 |
| [`src/shared/projectReplaceLimits.ts`](../src/shared/projectReplaceLimits.ts) | ready | 1 | 0 | 97 |
| [`src/shared/rubyWasmVersion.ts`](../src/shared/rubyWasmVersion.ts) | caution | 9 | 1 | 95 |
| [`src/shared/shareProtocol.ts`](../src/shared/shareProtocol.ts) | ready | 1 | 0 | 97 |
| [`src/shared/sqlHttp/`](../src/shared/sqlHttp/) | caution | 440 | 10 | 45 |
| [`src/shared/toolchainBinary.ts`](../src/shared/toolchainBinary.ts) | ready | 7 | 0 | 95 |
| [`src/shared/utilityPipelineLimits.ts`](../src/shared/utilityPipelineLimits.ts) | ready | 1 | 0 | 97 |
| [`license-server/scripts/`](../license-server/scripts/) | ready | 163 | 0 | 62 |
| [`src/shared/plugins/`](../src/shared/plugins/) | ready | 262 | 2 | 74 |
| [`src/shared/result.ts`](../src/shared/result.ts) | ready | 3 | 0 | 95 |
| [`src/shared/sqlConnections.ts`](../src/shared/sqlConnections.ts) | caution | 498 | 16 | 43 |
| [`src/shared/telemetry/`](../src/shared/telemetry/) | ready | 1080 | 6 | 55 |
| [`src/shared/lspBridge.ts`](../src/shared/lspBridge.ts) | ready | 25 | 0 | 88 |
| [`src/shared/projectTerminal.ts`](../src/shared/projectTerminal.ts) | ready | 37 | 0 | 86 |
| [`src/main/sqlSsh/`](../src/main/sqlSsh/) | caution | 377 | 15 | 36 |
| [`src/shared/projectReplaceRegex.ts`](../src/shared/projectReplaceRegex.ts) | ready | 10 | 1 | 85 |
| [`src/main/sqlImport/`](../src/main/sqlImport/) | caution | 612 | 12 | 35 |
| [`src/renderer/validation/`](../src/renderer/validation/) | caution | 726 | 2 | 37 |
| [`src/shared/generatedJs.ts`](../src/shared/generatedJs.ts) | ready | 6 | 1 | 82 |
| [`update-server/src/telemetry.ts`](../update-server/src/telemetry.ts) | caution | 1443 | 5 | 43 |
| [`src/shared/projectLinguaSync.ts`](../src/shared/projectLinguaSync.ts) | caution | 834 | 17 | 27 |
| [`src/shared/dependencies/`](../src/shared/dependencies/) | caution | 965 | 13 | 19 |
| [`src/shared/sqlCatalog/`](../src/shared/sqlCatalog/) | caution | 581 | 7 | 41 |
| [`website/public/scripts/`](../website/public/scripts/) | caution | 919 | 0 | 42 |
| [`license-server/src/handlers/`](../license-server/src/handlers/) | caution | 1765 | 1 | 21 |
| [`src/shared/sqlStatements.ts`](../src/shared/sqlStatements.ts) | caution | 913 | 17 | 0 |
| [`src/node/`](../src/node/) | caution | 889 | 9 | 16 |
| [`scripts/lib/`](../scripts/lib/) | blocked | 2297 | 62 | 0 |
| [`scripts/`](../scripts/) | blocked | 13749 | 131 | 0 |
| [`src/cli/runtime/`](../src/cli/runtime/) | caution | 1702 | 22 | 3 |
| [`src/shared/importers/`](../src/shared/importers/) | caution | 3223 | 18 | 0 |
| [`src/main/`](../src/main/) | caution | 26660 | 338 | 0 |
| [`src/renderer/workers/`](../src/renderer/workers/) | blocked | 5623 | 66 | 0 |
| [`website/src/lib/`](../website/src/lib/) | caution | 1920 | 49 | 0 |
| [`license-server/src/lib/`](../license-server/src/lib/) | caution | 2161 | 72 | 0 |
| [`src/renderer/`](../src/renderer/) | keep | 155825 | 2134 | 0 |
| [`src/web/`](../src/web/) | keep | 1309 | 9 | 0 |
| [`src/shared/curlParser.ts`](../src/shared/curlParser.ts) | caution | 710 | 1 | 27 |
| [`website/scripts/`](../website/scripts/) | caution | 1462 | 0 | 0 |

18 of these units have no port on purpose (3 blocked, 15 kept in the original), so 175 units are left to port:

- `website/src/pages/`: keep, UI code: keep in the original language
- `website/src/components/`: keep, UI code: keep in the original language
- `website/src/components/features/`: keep, UI code: keep in the original language
- `website/src/layouts/`: keep, UI code: keep in the original language
- `website/src/pages/cli/`: keep, UI code: keep in the original language
- `website/src/pages/compare/`: keep, UI code: keep in the original language
- `website/src/pages/docs/`: keep, UI code: keep in the original language
- `website/src/pages/es/`: keep, UI code: keep in the original language
- `website/src/pages/es/cli/`: keep, UI code: keep in the original language
- `website/src/pages/es/compare/`: keep, UI code: keep in the original language
- `website/src/pages/es/docs/`: keep, UI code: keep in the original language
- `website/src/pages/es/migrate/`: keep, UI code: keep in the original language
- `website/src/pages/migrate/`: keep, UI code: keep in the original language
- `scripts/lib/`: blocked, `vite` has no Rust equivalent; Uses dynamic code (eval, code built at runtime or computed imports)
- `scripts/`: blocked, `vite` has no Rust equivalent; Uses dynamic code (eval, code built at runtime or computed imports)
- `src/renderer/workers/`: blocked, Uses dynamic code (eval, code built at runtime or computed imports)
- `src/renderer/`: keep, UI code: keep in the original language
- `src/web/`: keep, UI code: keep in the original language

## Port details

### `src/cli/helpCatalog.ts` in `rust/helpcatalog-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/helpcatalog-rs`
- **Source:** [`src/cli/helpCatalog.ts`](../src/cli/helpCatalog.ts)
- **Crate:** [`rust/helpcatalog-rs`](../rust/helpcatalog-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/helpcatalog-rs/src/port.rs), [`cases.jsonl`](../rust/helpcatalog-rs/cases.jsonl), [`rust-anything.json`](../rust/helpcatalog-rs/rust-anything.json)
- **Recording:** 1 case, 5.4 KB
- **Original:** unchanged
- **Last diff:** 1/1 case matches, 2026-12-28 (previous port)
- **Last gate:** passed, 1/1 case matches, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `renderCliHelpText`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** 2026-12-28: wired to lingua, list, completion, gate SKIPPED

### `src/shared/capsuleVerification.ts` in `rust/capsuleverification-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/capsuleverification-rs`
- **Source:** [`src/shared/capsuleVerification.ts`](../src/shared/capsuleVerification.ts)
- **Crate:** [`rust/capsuleverification-rs`](../rust/capsuleverification-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/capsuleverification-rs/src/port.rs), [`cases.jsonl`](../rust/capsuleverification-rs/cases.jsonl), [`rust-anything.json`](../rust/capsuleverification-rs/rust-anything.json)
- **Recording:** 411 cases, 302.8 KB
- **Original:** unchanged
- **Last diff:** 411/411 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 411/411 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `compareCapsuleStreams`, `capsuleStrictVerificationRefusal`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/contentHash.ts` in `rust/contenthash-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/contenthash-rs`
- **Source:** [`src/shared/contentHash.ts`](../src/shared/contentHash.ts)
- **Crate:** [`rust/contenthash-rs`](../rust/contenthash-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/contenthash-rs/src/port.rs), [`cases.jsonl`](../rust/contenthash-rs/cases.jsonl), [`rust-anything.json`](../rust/contenthash-rs/rust-anything.json)
- **Recording:** 230 cases, 32.1 KB
- **Original:** unchanged
- **Last diff:** 230/230 cases match, 2026-12-28
- **Last gate:** passed, 230/230 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `computeContentHash`
- **Kept in the original:** `computeBytesHash`
- **Switched on:** no
- **Last change:** none

### `src/shared/envVarScopes.ts` in `rust/envvarscopes-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/envvarscopes-rs`
- **Source:** [`src/shared/envVarScopes.ts`](../src/shared/envVarScopes.ts)
- **Crate:** [`rust/envvarscopes-rs`](../rust/envvarscopes-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/envvarscopes-rs/src/port.rs), [`cases.jsonl`](../rust/envvarscopes-rs/cases.jsonl), [`rust-anything.json`](../rust/envvarscopes-rs/rust-anything.json)
- **Recording:** 929 cases, 376.5 KB
- **Original:** unchanged
- **Last diff:** 929/929 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 929/929 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `validateEnvVarKey`, `sanitizeScope`, `mergeEnvScopes`, `traceEnvScopes`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** 2026-12-28: wired to run, gate SKIPPED, replay 416/416

### `src/shared/httpSensitiveHeaders.ts` in `rust/httpsensitiveheaders-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/httpsensitiveheaders-rs`
- **Source:** [`src/shared/httpSensitiveHeaders.ts`](../src/shared/httpSensitiveHeaders.ts)
- **Crate:** [`rust/httpsensitiveheaders-rs`](../rust/httpsensitiveheaders-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/httpsensitiveheaders-rs/src/port.rs), [`cases.jsonl`](../rust/httpsensitiveheaders-rs/cases.jsonl), [`rust-anything.json`](../rust/httpsensitiveheaders-rs/rust-anything.json)
- **Recording:** 50 cases, 5.1 KB
- **Original:** unchanged
- **Last diff:** 50/50 cases match, 2026-12-28
- **Last gate:** passed, 50/50 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isBaselineSensitiveHttpHeader`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/httpWorkspaceHeaders.ts` in `rust/httpworkspaceheaders-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/httpworkspaceheaders-rs`
- **Source:** [`src/shared/httpWorkspaceHeaders.ts`](../src/shared/httpWorkspaceHeaders.ts)
- **Crate:** [`rust/httpworkspaceheaders-rs`](../rust/httpworkspaceheaders-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/httpworkspaceheaders-rs/src/port.rs), [`cases.jsonl`](../rust/httpworkspaceheaders-rs/cases.jsonl), [`rust-anything.json`](../rust/httpworkspaceheaders-rs/rust-anything.json)
- **Recording:** 1468 cases, 242.4 KB
- **Original:** unchanged
- **Last diff:** 1468/1468 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 1468/1468 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isHeaderSensitive`, `redactResponseHeaders`, `buildAuthHeader`, `authInjectedHeaderName`
- **Kept in the original:** `composeRequestHeaders`
- **Switched on:** no
- **Last change:** 2026-12-28: wired to http, gate SKIPPED, replay 415/416

### `src/shared/httpWorkspaceQuery.ts` in `rust/httpworkspacequery-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/httpworkspacequery-rs`
- **Source:** [`src/shared/httpWorkspaceQuery.ts`](../src/shared/httpWorkspaceQuery.ts)
- **Crate:** [`rust/httpworkspacequery-rs`](../rust/httpworkspacequery-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/httpworkspacequery-rs/src/port.rs), [`cases.jsonl`](../rust/httpworkspacequery-rs/cases.jsonl), [`rust-anything.json`](../rust/httpworkspacequery-rs/rust-anything.json)
- **Recording:** 804 cases, 128.8 KB
- **Original:** unchanged
- **Last diff:** 804/804 cases match, 2026-12-28
- **Last gate:** passed, 804/804 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `urlToParams`, `reconcileParamsWithUrl`, `paramsToUrl`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/networkPolicy.ts` in `rust/networkpolicy-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/networkpolicy-rs`
- **Source:** [`src/shared/networkPolicy.ts`](../src/shared/networkPolicy.ts)
- **Crate:** [`rust/networkpolicy-rs`](../rust/networkpolicy-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/networkpolicy-rs/src/port.rs), [`cases.jsonl`](../rust/networkpolicy-rs/cases.jsonl), [`rust-anything.json`](../rust/networkpolicy-rs/rust-anything.json)
- **Recording:** 288 cases, 47.3 KB
- **Original:** unchanged
- **Last diff:** 288/288 cases match, 2026-12-28
- **Last gate:** passed, 288/288 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isNetworkHost`, `networkBlockedMessage`
- **Kept in the original:** `isNetworkPolicy`, `sanitizeNetworkPolicy`, `decideNetworkHost`
- **Switched on:** no
- **Last change:** none

### `src/shared/redaction.ts` in `rust/redaction-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/redaction-rs`
- **Source:** [`src/shared/redaction.ts`](../src/shared/redaction.ts)
- **Crate:** [`rust/redaction-rs`](../rust/redaction-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/redaction-rs/src/port.rs), [`cases.jsonl`](../rust/redaction-rs/cases.jsonl), [`rust-anything.json`](../rust/redaction-rs/rust-anything.json)
- **Recording:** 678 cases, 73.4 KB
- **Original:** unchanged
- **Last diff:** 678/678 cases match, 2026-12-28
- **Last gate:** passed, 678/678 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `keyLooksSensitive`, `valueLooksSensitive`, `redactFlatRecord`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/reproPolicy.ts` in `rust/repropolicy-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/repropolicy-rs`
- **Source:** [`src/shared/reproPolicy.ts`](../src/shared/reproPolicy.ts)
- **Crate:** [`rust/repropolicy-rs`](../rust/repropolicy-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/repropolicy-rs/src/port.rs), [`cases.jsonl`](../rust/repropolicy-rs/cases.jsonl), [`rust-anything.json`](../rust/repropolicy-rs/rust-anything.json)
- **Recording:** 1776 cases, 758.8 KB
- **Original:** unchanged
- **Last diff:** 1776/1776 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 1776/1776 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isRecord`, `findUnknownKey`, `parseReproPolicy`, `narrowReproPolicy`, `isReproPolicyWithin`, `computeReproPolicyDigest`
- **Kept in the original:** `requiredReproControls`, `resolveReproEffectivePolicy`, `computeReproEffectivePolicyDigest`, `DEFAULT_REPRO_REQUEST`
- **Switched on:** no
- **Last change:** 2026-12-28: wired to repro, gate SKIPPED, replay 416/416

### `src/shared/runCapsule.ts` in `rust/runcapsule-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/runcapsule-rs`
- **Source:** [`src/shared/runCapsule.ts`](../src/shared/runCapsule.ts)
- **Crate:** [`rust/runcapsule-rs`](../rust/runcapsule-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/runcapsule-rs/src/port.rs), [`cases.jsonl`](../rust/runcapsule-rs/cases.jsonl), [`rust-anything.json`](../rust/runcapsule-rs/rust-anything.json)
- **Recording:** 758 cases, 4.7 MB
- **Original:** unchanged
- **Last diff:** 758/758 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 758/758 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `bucketCapsuleSize`, `sanitizeRunCapsule`, `summarizeRunCapsule`
- **Kept in the original:** `buildRunCapsule`, `applyCapsuleMigrations`, `parseRunCapsule`, `utf8ByteLength`, `computeContentHash`
- **Switched on:** no
- **Last change:** 2026-12-28: wired to capsule, gate SKIPPED, replay 416/416

### `src/shared/rustEdition.ts` in `rust/rustedition-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/rustedition-rs`
- **Source:** [`src/shared/rustEdition.ts`](../src/shared/rustEdition.ts)
- **Crate:** [`rust/rustedition-rs`](../rust/rustedition-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/rustedition-rs/src/port.rs), [`cases.jsonl`](../rust/rustedition-rs/cases.jsonl), [`rust-anything.json`](../rust/rustedition-rs/rust-anything.json)
- **Recording:** 252 cases, 22.1 KB
- **Original:** unchanged
- **Last diff:** 252/252 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 252/252 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `rustEditionFromProbe`
- **Kept in the original:** `sanitizeRustEditionPreference`, `resolveRustEdition`
- **Switched on:** no
- **Last change:** none

### `src/shared/sensitiveQueryParam.ts` in `rust/sensitivequeryparam-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/sensitivequeryparam-rs`
- **Source:** [`src/shared/sensitiveQueryParam.ts`](../src/shared/sensitiveQueryParam.ts)
- **Crate:** [`rust/sensitivequeryparam-rs`](../rust/sensitivequeryparam-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/sensitivequeryparam-rs/src/port.rs), [`cases.jsonl`](../rust/sensitivequeryparam-rs/cases.jsonl), [`rust-anything.json`](../rust/sensitivequeryparam-rs/rust-anything.json)
- **Recording:** 257 cases, 24.0 KB
- **Original:** unchanged
- **Last diff:** 257/257 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 257/257 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isSensitiveQueryParamKey`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** 2026-12-28: wired to project, gate SKIPPED, replay 416/416

### `src/shared/utf8.ts` in `rust/utf8-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/utf8-rs`
- **Source:** [`src/shared/utf8.ts`](../src/shared/utf8.ts)
- **Crate:** [`rust/utf8-rs`](../rust/utf8-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/utf8-rs/src/port.rs), [`cases.jsonl`](../rust/utf8-rs/cases.jsonl), [`rust-anything.json`](../rust/utf8-rs/rust-anything.json)
- **Recording:** 931 cases, 104.6 KB
- **Original:** unchanged
- **Last diff:** 931/931 cases match, 2026-12-28
- **Last gate:** passed, 931/931 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `utf8ByteLength`, `truncateUtf8`, `truncateUtf8WithMarker`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/utilities/cronPhrase.ts` in `rust/cronphrase-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/cronphrase-rs`
- **Source:** [`src/shared/utilities/cronPhrase.ts`](../src/shared/utilities/cronPhrase.ts)
- **Crate:** [`rust/cronphrase-rs`](../rust/cronphrase-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/cronphrase-rs/src/port.rs), [`cases.jsonl`](../rust/cronphrase-rs/cases.jsonl), [`rust-anything.json`](../rust/cronphrase-rs/rust-anything.json)
- **Recording:** 590 cases, 122.0 KB
- **Original:** unchanged
- **Last diff:** 590/590 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 590/590 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `phraseToCron`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/utilities/qrCapacity.ts` in `rust/qrcapacity-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/qrcapacity-rs`
- **Source:** [`src/shared/utilities/qrCapacity.ts`](../src/shared/utilities/qrCapacity.ts)
- **Crate:** [`rust/qrcapacity-rs`](../rust/qrcapacity-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/qrcapacity-rs/src/port.rs), [`cases.jsonl`](../rust/qrcapacity-rs/cases.jsonl), [`rust-anything.json`](../rust/qrcapacity-rs/rust-anything.json)
- **Recording:** 434 cases, 132.4 KB
- **Original:** unchanged
- **Last diff:** 434/434 cases match, 2026-12-28
- **Last gate:** passed, 434/434 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `qrVersionAtM`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

### `src/shared/utilities/stringInspect.ts` in `rust/stringinspect-rs`

- **Status:** gate passed
- **Next step:** switch it on with `rust-anything enable rust/stringinspect-rs`
- **Source:** [`src/shared/utilities/stringInspect.ts`](../src/shared/utilities/stringInspect.ts)
- **Crate:** [`rust/stringinspect-rs`](../rust/stringinspect-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/stringinspect-rs/src/port.rs), [`cases.jsonl`](../rust/stringinspect-rs/cases.jsonl), [`rust-anything.json`](../rust/stringinspect-rs/rust-anything.json)
- **Recording:** 438 cases, 2.1 MB
- **Original:** unchanged
- **Last diff:** 438/438 cases match, 2026-12-28
- **Last gate:** passed, 438/438 cases match, 2026-12-28
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `inspect`
- **Kept in the original:** `stringInspectAdapter`
- **Switched on:** no
- **Last change:** none

### `src/shared/utilities/urlComponent.ts` in `rust/urlcomponent-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/urlcomponent-rs`
- **Source:** [`src/shared/utilities/urlComponent.ts`](../src/shared/utilities/urlComponent.ts)
- **Crate:** [`rust/urlcomponent-rs`](../rust/urlcomponent-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/urlcomponent-rs/src/port.rs), [`cases.jsonl`](../rust/urlcomponent-rs/cases.jsonl), [`rust-anything.json`](../rust/urlcomponent-rs/rust-anything.json)
- **Recording:** 530 cases, 56.6 KB
- **Original:** unchanged
- **Last diff:** 530/530 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 530/530 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `encodeUrlComponent`, `decodeUrlComponentSafe`
- **Kept in the original:** `urlEncodeAdapter`, `urlDecodeAdapter`
- **Switched on:** no
- **Last change:** 2026-12-28: wired to utility, gate SKIPPED, replay 416/416

### `src/shared/windowsCmdShim.ts` in `rust/windowscmdshim-rs`

- **Status:** recorded
- **Next step:** diff it with `rust-anything diff rust/windowscmdshim-rs`
- **Source:** [`src/shared/windowsCmdShim.ts`](../src/shared/windowsCmdShim.ts)
- **Crate:** [`rust/windowscmdshim-rs`](../rust/windowscmdshim-rs), TypeScript/JavaScript (`napi`): [`src/port.rs`](../rust/windowscmdshim-rs/src/port.rs), [`cases.jsonl`](../rust/windowscmdshim-rs/cases.jsonl), [`rust-anything.json`](../rust/windowscmdshim-rs/rust-anything.json)
- **Recording:** 609 cases, 76.5 KB
- **Original:** unchanged
- **Last diff:** 609/609 cases match, 2026-12-28 (previous port)
- **Last gate:** passed, 609/609 cases match, 2026-12-28 (previous port)
- **Speed:** not measured (`rust-anything report` measures it)
- **In Rust:** `isCmdShimSafeArgument`, `cmdShimVerbatimArgs`
- **Kept in the original:** -
- **Switched on:** no
- **Last change:** none

Regenerate with `rust-anything map --write`. Commit this file: when the original changes upstream, the next map marks every port whose recording it outdated.
