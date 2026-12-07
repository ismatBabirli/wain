import SwiftUI

struct CodexPermissionRows: View {
    let mode: String
    let options: CodexApprovalOptions?
    let select: (String) -> Void

    var body: some View {
        ForEach(Picks.codexStances, id: \.0) { option, label in
            PickDivider()
            Button {
                select(option)
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(label).font(.subheadline)
                        Spacer()
                        if effective == option {
                            Image(systemName: "checkmark").accessibilityHidden(true)
                        }
                    }
                    if option == "approveForMe" {
                        Text(options?.reason ?? Picks.reviewDescription)
                            .font(.footnote)
                            .foregroundStyle(Theme.tertiary)
                    }
                }
                .padding(.horizontal, Theme.Space.m)
                .padding(.vertical, Theme.Space.s)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(option == "approveForMe" ? options?.reviewing != true : options?.allows(option) == false)
            .accessibilityAddTraits(effective == option ? .isSelected : [])
        }
    }

    private var effective: String {
        if mode == "approveForMe", let options, !options.reviewing {
            return options.effective ?? ""
        }
        return mode
    }
}
