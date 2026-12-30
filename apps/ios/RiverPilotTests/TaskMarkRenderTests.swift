import RiverPilotKit
import SwiftUI
import Testing
import UIKit

@testable import RiverPilot

@MainActor
struct TaskMarkRenderTests {
    private static let sampleTaskMarkdown = """
        Here is where the sound effects pass stands:

        - [x] Compose the title theme and verify smooth looping on every bend
        - [x] Add the rock splash with volume scaled to ship speed
          - [x] Tune low-pass filter for glancing hits
          - [x] Check [audio spec](https://example.com/rapids/audio)
        - [/] Mix the oar strokes and water ambience so they stay clear during fast stretches without drowning out rock warnings
        - [ ] Run a full ten-lap playtest and verify peak levels
        """

    @Test func spinnerStartsOnlyInWindowAndStopsWhenPausedOrDetached() {
        let view = TaskSpinnerView(frame: CGRect(x: 0, y: 0, width: 15, height: 15))
        view.update(diameter: 15, lineWidth: 1.6, turning: true)
        #expect(!view.isAnimating, "detached spinner must not animate off screen")

        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
            window.windowScene = scene
        }
        window.addSubview(view)
        view.layoutIfNeeded()
        #expect(view.isAnimating, "visible spinner animates on Core Animation")
        #expect(TaskSpinnerView.turn == 0.8, "matches desktop 800ms rotation speed")

        // Reduce Motion, off-screen scroll visibility, backgrounding, or hidden tab turns turning=false.
        view.update(diameter: 15, lineWidth: 1.6, turning: false)
        #expect(!view.isAnimating, "turning=false removes the animation immediately")

        view.update(diameter: 15, lineWidth: 1.6, turning: true)
        #expect(view.isAnimating)
        view.removeFromSuperview()
        #expect(!view.isAnimating, "detaching from window removes the animation")
    }

    @Test func offScreenSpinnerInScrollViewStopsAnimating() async {
        func findSpinners(in view: UIView) -> [TaskSpinnerView] {
            var found: [TaskSpinnerView] = []
            if let spinner = view as? TaskSpinnerView { found.append(spinner) }
            for subview in view.subviews { found += findSpinners(in: subview) }
            return found
        }

        func findScrollView(in view: UIView) -> UIScrollView? {
            if let scroll = view as? UIScrollView { return scroll }
            for subview in view.subviews {
                if let found = findScrollView(in: subview) { return found }
            }
            return nil
        }

        let content = ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    TaskMark(state: .inProgress)
                    Text("Visible task")
                }
                Color.clear.frame(height: 2_400)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    TaskMark(state: .inProgress)
                    Text("Off-screen task")
                }
            }
            .padding(16)
        }
        .environment(\.scenePhase, .active)
        let controller = UIHostingController(rootView: content)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 600))
        if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
            window.windowScene = scene
        }
        window.rootViewController = controller
        window.isHidden = false
        controller.view.frame = window.bounds
        controller.view.layoutIfNeeded()
        defer { window.isHidden = true }

        // Let SwiftUI flush its initial scroll-visibility geometry pass.
        for _ in 0..<25 {
            try? await Task.sleep(for: .milliseconds(30))
            let spinners = findSpinners(in: window).sorted {
                $0.convert($0.bounds, to: window).minY < $1.convert($1.bounds, to: window).minY
            }
            if spinners.count == 2, spinners[0].isAnimating, !spinners[1].isAnimating {
                break
            }
        }
        let spinners = findSpinners(in: window).sorted {
            $0.convert($0.bounds, to: window).minY < $1.convert($1.bounds, to: window).minY
        }
        #expect(spinners.count == 2)
        if spinners.count == 2 {
            #expect(spinners[0].isAnimating, "visible spinner animates on screen")
            #expect(!spinners[1].isAnimating, "off-screen spinner in ScrollView stops animating")

            // Scroll the first spinner off screen and bring the second on screen.
            if let scrollView = findScrollView(in: window) {
                let targetY = max(0, scrollView.contentSize.height - scrollView.bounds.height)
                scrollView.setContentOffset(CGPoint(x: 0, y: targetY), animated: false)
                scrollView.layoutIfNeeded()
                for _ in 0..<25 {
                    try? await Task.sleep(for: .milliseconds(30))
                    if !spinners[0].isAnimating, spinners[1].isAnimating { break }
                }
                #expect(!spinners[0].isAnimating, "scrolled-off spinner stops animating")
                #expect(spinners[1].isAnimating, "scrolled-on spinner resumes animating")
            }
        }
    }

    @Test func colorsMatchDesktopRolesInLightDarkAndAllPalettes() {
        for palette in PaletteID.allCases {
            for (style, pureBlack) in [(UIUserInterfaceStyle.light, false), (.dark, false), (.dark, true)] {
                let traits = UITraitCollection { mutable in
                    mutable.userInterfaceStyle = style
                    mutable.palette = palette
                    mutable.pureBlack = pureBlack
                }
                let ink = Theme.threadInkUI.resolvedColor(with: traits)
                let canvas = Theme.themedUI(.canvas, UIColor(resource: .Theme.canvas)).resolvedColor(with: traits)
                let subtle = Theme.themedUI(.subtle, UIColor(resource: .Theme.subtle)).resolvedColor(with: traits)
                let border = Theme.themedUI(.border, UIColor(resource: .Theme.border)).resolvedColor(with: traits)

                // Done circle fill (`--text`) and checkmark (`--canvas`) stay high contrast in every mode and palette.
                var ir: CGFloat = 0, ig: CGFloat = 0, ib: CGFloat = 0, ia: CGFloat = 0
                var cr: CGFloat = 0, cg: CGFloat = 0, cb: CGFloat = 0, ca: CGFloat = 0
                ink.getRed(&ir, green: &ig, blue: &ib, alpha: &ia)
                canvas.getRed(&cr, green: &cg, blue: &cb, alpha: &ca)
                #expect(abs(ir - cr) + abs(ig - cg) + abs(ib - cb) > 1.5, "\(palette) \(style) done circle contrast")

                // Todo ring (`--subtle`) and in-progress track (`--border`) are opaque, distinct colours.
                #expect(subtle.cgColor.alpha == 1)
                #expect(border.cgColor.alpha == 1)
            }
        }
    }

    @Test func planTaskStatusMapsToSharedTaskMarkStates() {
        #expect(MarkdownTaskState(planStatus: "completed") == .done)
        #expect(MarkdownTaskState(planStatus: "done") == .done)
        #expect(MarkdownTaskState(planStatus: "in_progress") == .inProgress)
        #expect(MarkdownTaskState(planStatus: "pending") == .todo)
        #expect(MarkdownTaskState(planStatus: nil) == .todo)
        #expect(MarkdownTaskState(planStatus: "cancelled") == nil)
    }

    @Test func docPreviewExtractsThreeTaskStatesWithoutDoubleBullets() {
        let preview = DocPreview(
            title: "Checklist",
            text: """
                - [x] Finished item
                  - [x] Nested done
                  - [/] Nested active
                - [/] Active item
                - [ ] Pending item
                - Plain bullet
                """
        )
        #expect(preview.lines == [
            .init(text: "Finished item", task: .done),
            .init(text: "Nested done", task: .done),
            .init(text: "Nested active", task: .inProgress),
            .init(text: "Active item", task: .inProgress),
            .init(text: "Pending item", task: .todo),
            .init(text: "• Plain bullet"),
        ])
    }

    @Test func taskSpinnerStopsWhenTabInactiveOrSceneBackgrounded() async {
        func findSpinners(in view: UIView) -> [TaskSpinnerView] {
            var found: [TaskSpinnerView] = []
            if let spinner = view as? TaskSpinnerView { found.append(spinner) }
            for subview in view.subviews { found += findSpinners(in: subview) }
            return found
        }

        func host(tabActive: Bool, scenePhase: ScenePhase) async -> Bool {
            let view = TaskMark(state: .inProgress)
                .environment(\.isTabActive, tabActive)
                .environment(\.scenePhase, scenePhase)
            let controller = UIHostingController(rootView: view)
            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
            if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
                window.windowScene = scene
            }
            window.rootViewController = controller
            window.isHidden = false
            controller.view.frame = window.bounds
            controller.view.layoutIfNeeded()
            defer { window.isHidden = true }
            try? await Task.sleep(for: .milliseconds(40))
            return findSpinners(in: window).first?.isAnimating == true
        }

        #expect(await host(tabActive: true, scenePhase: .active), "active visible spinner animates")
        #expect(await !host(tabActive: false, scenePhase: .active), "hidden tab stops spinner")
        #expect(await !host(tabActive: true, scenePhase: .background), "background scene stops spinner")
    }

    @Test func liveTasksPromotesFirstOpenTaskOnlyWhenNoneIsInProgress() async {
        func findSpinners(in view: UIView) -> [TaskSpinnerView] {
            var found: [TaskSpinnerView] = []
            if let spinner = view as? TaskSpinnerView { found.append(spinner) }
            for subview in view.subviews { found += findSpinners(in: subview) }
            return found
        }

        func spinnerCount(markdown: String, live: Bool) async -> Int {
            let view = MarkdownView(text: markdown)
                .environment(\.liveTasks, live)
                .environment(\.scenePhase, .active)
                .frame(width: 360)
            let controller = UIHostingController(rootView: view)
            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 400))
            if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
                window.windowScene = scene
            }
            window.rootViewController = controller
            window.isHidden = false
            controller.view.frame = window.bounds
            controller.view.layoutIfNeeded()
            defer { window.isHidden = true }
            try? await Task.sleep(for: .milliseconds(40))
            return findSpinners(in: window).filter(\.isAnimating).count
        }

        let openOnly = "- [x] Merge\n- [ ] Build\n- [ ] Release"
        let explicit = "- [x] Merge\n- [/] Build\n- [ ] Release"
        #expect(await spinnerCount(markdown: openOnly, live: false) == 0)
        #expect(await spinnerCount(markdown: openOnly, live: true) == 1)
        #expect(await spinnerCount(markdown: explicit, live: true) == 1)
    }

    @Test func streamingBlocksKeepTaskListIntactAcrossSplits() {
        let prefix = String(repeating: "Completed intro paragraph with enough text to pass the streaming split threshold.\n\n", count: 8)
        let markdown = prefix + Self.sampleTaskMarkdown + "\n\n  Indented continuation under the final task item."
        let streamed = MarkdownCache.streamingBlocks(markdown)
        let full = MarkdownCache.blocks(markdown)
        let streamedLists = streamed.compactMap { block -> [MarkdownListItem]? in
            if case .list(_, _, let items) = block { items } else { nil }
        }
        let fullLists = full.compactMap { block -> [MarkdownListItem]? in
            if case .list(_, _, let items) = block { items } else { nil }
        }
        #expect(streamedLists.count == fullLists.count)
        #expect(streamedLists.last?.map(\.task) == [.done, .done, .inProgress, .todo])
        #expect(streamedLists.last?.last?.blocks.count == 2, "indented continuation stays inside final list item")
    }

    @Test func taskListLayoutScalesWithDynamicTypeAndReadingSize() {
        func measure(_ view: some View, width: CGFloat = 360) -> CGSize {
            let controller = UIHostingController(rootView: view.frame(width: width))
            controller.safeAreaRegions = []
            return controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
        }

        let standard = measure(
            MarkdownView(text: Self.sampleTaskMarkdown)
                .font(ReadingSize.font(ReadingSize.standard, for: .large))
                .environment(\.readingFontSize, ReadingSize.standard)
                .environment(\.dynamicTypeSize, .large)
        )
        let largeReading = measure(
            MarkdownView(text: Self.sampleTaskMarkdown)
                .font(ReadingSize.font(19, for: .large))
                .environment(\.readingFontSize, 19)
                .environment(\.dynamicTypeSize, .large)
        )
        let accessibilityLarge = measure(
            MarkdownView(text: Self.sampleTaskMarkdown)
                .font(ReadingSize.font(ReadingSize.standard, for: .accessibility3))
                .environment(\.readingFontSize, ReadingSize.standard)
                .environment(\.dynamicTypeSize, .accessibility3)
        )

        #expect(standard.height > 120)
        #expect(largeReading.height > standard.height, "larger in-app ReadingSize grows task list layout")
        #expect(accessibilityLarge.height > largeReading.height, "Accessibility Dynamic Type scales task list layout")
        #expect(ReadingSize.scaledValue(15, for: .large) == 15)
        #expect(ReadingSize.scaledValue(19, for: .large) == 19)
        #expect(ReadingSize.scaledValue(15, for: .accessibility3) > ReadingSize.scaledValue(19, for: .large))
    }

    @Test func rendersTaskListsInLightAndDarkAndLargeText() throws {
        try RenderPreview.write("task-lists") {
            MarkdownView(text: Self.sampleTaskMarkdown)
                .font(ReadingSize.font(ReadingSize.standard, for: .large))
                .environment(\.readingFontSize, ReadingSize.standard)
                .environment(\.dynamicTypeSize, .large)
                .background(Theme.Palette.canvas)
        }
        try RenderPreview.write("task-lists-large") {
            MarkdownView(text: Self.sampleTaskMarkdown)
                .font(ReadingSize.font(ReadingSize.standard, for: .accessibility2))
                .environment(\.readingFontSize, ReadingSize.standard)
                .environment(\.dynamicTypeSize, .accessibility2)
                .background(Theme.Palette.canvas)
        }
        try RenderPreview.write("task-lists-still") {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    TaskMark(state: .done, spins: false)
                    Text("Done task keeps primary ink")
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    TaskMark(state: .inProgress, spins: false)
                    Text("In progress ring stands still with Reduce Motion")
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    TaskMark(state: .todo, spins: false)
                    Text("To do shows subtle empty circle")
                }
            }
            .font(ReadingSize.font(ReadingSize.standard))
            .background(Theme.Palette.canvas)
        }
    }

    @Test func rendersPlanAndBriefTaskListsWithSharedMarks() throws {
        let model = AppModel(
            keys: InMemoryDeviceKeyStore(), pairings: InMemoryDirectPairingStore(),
            transportKeys: InMemoryTransportKeyStore(), removals: InMemoryPendingRemovalStore())
        let plan = PlanDetail(
            id: "plan-1",
            title: "Sound effects pass",
            summary: "Track music and splashes across the rapids level.",
            text: """
                ## Notes

                - [x] Theme loops cleanly
                - [/] Balancing oar strokes
                - [ ] Final playtest
                """,
            state: "active",
            threadId: nil,
            threadTitle: "Music",
            todos: [
                PlanTask(id: "1", content: "Compose title theme", status: "completed"),
                PlanTask(id: "2", content: "Mix oar strokes", status: "in_progress"),
                PlanTask(id: "3", content: "Run ten-lap playtest", status: "pending"),
            ],
            kind: "plan",
            revision: 2,
            at: nil,
            builtRevision: nil
        )
        try RenderPreview.write("task-lists-plan") {
            PlanDetailView(model: model, hostId: "h", planId: "plan-1", preloaded: plan)
                .frame(height: 520)
        }
    }
}
