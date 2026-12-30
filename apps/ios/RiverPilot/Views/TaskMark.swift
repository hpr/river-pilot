import RiverPilotKit
import SwiftUI
import UIKit

extension EnvironmentValues {
    /// Base point size (at default Dynamic Type) for reading surfaces such as transcripts,
    /// so task marks scale with both the in-app Reading Size setting and system Dynamic Type.
    @Entry var readingFontSize: CGFloat = ReadingSize.standard
    /// Whether this Markdown block is the newest task list of a running thread, promoting the
    /// first open `[ ]` item to spinning when no item is explicitly written `[/]` (desktop `LiveTasks`).
    @Entry var liveTasks: Bool = false
}

/// A Markdown or plan task mark matching desktop River Pilot (`task-lists.css` / `Markdown.tsx`):
/// - `.done`: filled text-ink circle with a canvas-coloured checkmark (`var(--text)` / `var(--canvas)`)
/// - `.inProgress`: border-coloured ring with a text-ink top arc spinning at 800 ms/rev (`var(--border)` / `var(--text)`)
/// - `.todo`: empty subtle-coloured circle (`var(--subtle)`)
///
/// Relative proportions follow desktop (`14px` mark at `14px` reading font, `1.5px` stroke,
/// `10×10` checkmark in a `12×12` viewBox).
struct TaskMark: View {
    let state: MarkdownTaskState
    /// Fixed point diameter for miniature previews that do not scale with Dynamic Type.
    var fixedSize: CGFloat?
    /// Whether `.inProgress` animates. Miniature cards keep the ring still.
    var spins = true

    @Environment(\.readingFontSize) private var readingFontSize
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// Outer diameter in points: 1.0em relative to the surrounding reading text (desktop 14px / 14px).
    var diameter: CGFloat {
        fixedSize ?? ReadingSize.scaledValue(readingFontSize, for: dynamicTypeSize)
    }

    /// Ring stroke width scaled proportionally from desktop's 1.5px at 14px.
    var lineWidth: CGFloat {
        max(1, diameter * (1.5 / 14))
    }

    var body: some View {
        let size = diameter
        glyph
            .frame(width: size, height: size)
            .alignmentGuide(.firstTextBaseline) { dimensions in
                // Desktop places its 1em mark at top: 0.35em in a 1.65em line, optically centering
                // it on the first line's cap/x-height (~0.175em below the baseline).
                dimensions[.bottom] - size * 0.175
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(state.accessibilityLabel)
    }

    @ViewBuilder
    private var glyph: some View {
        switch state {
        case .done:
            ZStack {
                Circle().fill(Theme.threadInk)
                TaskCheckmarkShape()
                    .stroke(
                        Theme.Palette.canvas,
                        style: StrokeStyle(
                            lineWidth: max(1, diameter * (1.25 / 14)),
                            lineCap: .round,
                            lineJoin: .round
                        )
                    )
            }
        case .inProgress:
            TaskSpinner(diameter: diameter, lineWidth: lineWidth, spins: spins)
        case .todo:
            Circle().strokeBorder(Theme.Palette.subtle, lineWidth: lineWidth)
        }
    }
}

/// Exact checkmark path from desktop `Markdown.tsx` (`10×10` SVG with `viewBox="0 0 12 12"`,
/// `M2.5 6.2 5 8.5 9.5 3.5`, centered inside the `14×14` circle).
private nonisolated struct TaskCheckmarkShape: Shape {
    func path(in rect: CGRect) -> Path {
        let inset = rect.width * (2.0 / 14.0)
        let scale = rect.width * (10.0 / 14.0) / 12.0
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + inset + x * scale, y: rect.minY + inset + y * scale)
        }
        var path = Path()
        path.move(to: point(2.5, 6.2))
        path.addLine(to: point(5.0, 8.5))
        path.addLine(to: point(9.5, 3.5))
        return path
    }
}

/// Leaf view for the spinning `.inProgress` task ring. Isolating scroll visibility, Reduce Motion,
/// tab visibility, and scene-phase subscriptions here ensures spinning and off-screen pausing never
/// redraw the enclosing message or list.
private struct TaskSpinner: View {
    let diameter: CGFloat
    let lineWidth: CGFloat
    let spins: Bool

    @State private var onScreen = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isTabActive) private var isTabActive

    private var active: Bool {
        spins && onScreen && !reduceMotion && scenePhase == .active && isTabActive
    }

    var body: some View {
        TaskSpinnerRepresentable(diameter: diameter, lineWidth: lineWidth, turning: active)
            .frame(width: diameter, height: diameter)
            .onGeometryChange(for: Bool.self) { proxy in
                guard let viewport = proxy.bounds(of: .scrollView) else { return true }
                return proxy.frame(in: .scrollView).intersects(CGRect(origin: .zero, size: viewport.size))
            } action: { visible in
                if onScreen != visible { onScreen = visible }
            }
    }
}

private struct TaskSpinnerRepresentable: UIViewRepresentable {
    let diameter: CGFloat
    let lineWidth: CGFloat
    let turning: Bool

    func makeUIView(context: Context) -> TaskSpinnerView { TaskSpinnerView() }

    func updateUIView(_ view: TaskSpinnerView, context: Context) {
        view.update(diameter: diameter, lineWidth: lineWidth, turning: turning)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TaskSpinnerView, context: Context) -> CGSize {
        CGSize(width: diameter, height: diameter)
    }
}

/// Core Animation render-server ring spinner: a stationary border-coloured ring with a top 90°
/// text-ink arc that rotates off the main thread (`0%` per-frame CPU) and stops when off screen,
/// hidden, backgrounded, or under Reduce Motion.
final class TaskSpinnerView: UIView {
    /// One full rotation in seconds, matching desktop `.task-mark[data-spinning='true']` (`800ms`).
    static let turn: CFTimeInterval = 0.8
    /// Shared clock so task spinners across a transcript turn in step and never glitch on updates.
    static let epoch = CACurrentMediaTime()
    static let animationKey = "turn"

    private static let trackUI = Theme.themedUI(.border, UIColor(resource: .Theme.border))

    private let track = CAShapeLayer()
    private let arc = CAShapeLayer()
    private var turning = false
    private var drawn: (diameter: CGFloat, lineWidth: CGFloat)?

    var isAnimating: Bool {
        arc.animation(forKey: Self.animationKey) != nil
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
        track.fillColor = nil
        arc.fillColor = nil
        arc.lineCap = .butt
        layer.addSublayer(track)
        layer.addSublayer(arc)
        applyColors()
        registerForTraitChanges([UITraitUserInterfaceStyle.self, PaletteTrait.self, PureBlackTrait.self]) { (self: Self, _) in
            self.applyColors()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func applyColors() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        track.strokeColor = Self.trackUI.resolvedColor(with: traitCollection).cgColor
        arc.strokeColor = Theme.threadInkUI.resolvedColor(with: traitCollection).cgColor
        CATransaction.commit()
    }

    func update(diameter: CGFloat, lineWidth: CGFloat, turning: Bool) {
        applyColors()
        if drawn?.diameter != diameter || drawn?.lineWidth != lineWidth {
            drawn = (diameter, lineWidth)
            let box = CGRect(x: 0, y: 0, width: diameter, height: diameter)
            let center = CGPoint(x: diameter / 2, y: diameter / 2)
            let radius = max(0, (diameter - lineWidth) / 2)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            track.bounds = box
            track.lineWidth = lineWidth
            track.path = UIBezierPath(
                arcCenter: center, radius: radius, startAngle: 0, endAngle: 2 * .pi, clockwise: true
            ).cgPath
            arc.bounds = box
            arc.lineWidth = lineWidth
            // Top 90° quarter-circle matching CSS `border-top-color: var(--text)` on a circle.
            arc.path = UIBezierPath(
                arcCenter: center, radius: radius, startAngle: -3 * .pi / 4, endAngle: -.pi / 4, clockwise: true
            ).cgPath
            CATransaction.commit()
        }
        self.turning = turning
        turn()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        track.position = center
        arc.position = center
        CATransaction.commit()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyColors()
        turn()
    }

    /// Starts the turn when visible and active, or removes the animation when off screen or still.
    private func turn() {
        let wanted = turning && window != nil
        let running = arc.animation(forKey: Self.animationKey) != nil
        if wanted, !running {
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = 2 * Double.pi
            spin.duration = Self.turn
            spin.repeatCount = .infinity
            spin.timingFunction = CAMediaTimingFunction(name: .linear)
            spin.isRemovedOnCompletion = false
            spin.beginTime = arc.convertTime(Self.epoch, from: nil)
            spin.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
            arc.add(spin, forKey: Self.animationKey)
        } else if !wanted, running {
            arc.removeAnimation(forKey: Self.animationKey)
        }
    }
}
