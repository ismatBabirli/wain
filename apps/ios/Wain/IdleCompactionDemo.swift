#if DEBUG
import SwiftUI
import ThinkingOrbs

/// Idle compaction's surfaces (#515) in every state, for simulator screenshots:
/// the settled rows, the dock phase line, and the Settings switch. Shown only
/// in DEBUG when `IDLE_COMPACTION_DEMO` is set in the launch environment.
struct IdleCompactionDemoView: View {
    /// `IDLE_COMPACTION_DEMO=off` launches with the switch off, for its screenshot.
    @State private var on = ProcessInfo.processInfo.environment["IDLE_COMPACTION_DEMO"] != "off"

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    CompactionLine(preTokens: 152_000, postTokens: 16_000, saved: 136_000, reason: "before_sending")
                    CompactionLine(preTokens: 152_000, postTokens: 16_000, saved: 136_000, reason: "idle")
                    CompactionLine(preTokens: nil, postTokens: nil, saved: nil, reason: "idle")
                    CompactionLine(preTokens: 152_000, postTokens: 16_000, saved: 136_000, reason: nil)
                    CompactionLine(preTokens: nil, postTokens: nil, saved: nil, reason: nil,
                                   error: "Auto-compaction failed: prompt is too long: 152000 tokens (context limit 131072)")
                }

                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    ForEach([CompactPhase.compacting, .sending, .failed], id: \.self) { phase in
                        HStack(spacing: Theme.Space.s) {
                            Orb(.working, size: 16)
                            Text(phase.text)
                                .font(Theme.Font.footnote)
                                .foregroundStyle(Theme.secondary)
                                .lineLimit(1)
                        }
                    }
                }

                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    GroupLabel("Chats")
                    RowGroup {
                        Toggle(isOn: $on) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Automatic idle compaction")
                                Text("Shortens long idle chats to lower the cost of your next message.")
                                    .font(Theme.Font.footnote)
                                    .foregroundStyle(Theme.tertiary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .toggleStyle(SwitchStyle())
                        .font(Theme.Font.body)
                        .padding(.leading, Theme.Space.l).padding(.trailing, 14)
                        .padding(.vertical, Theme.Space.m)
                    }
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
    }
}

#endif
