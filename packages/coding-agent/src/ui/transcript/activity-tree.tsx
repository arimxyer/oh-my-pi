/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import "../styles/activity-tree";

/** A terminal branch connects an activity entry to its enclosing run, not to a causal dependency. */
export type ActivityEdge = "branch" | "last";

/** Native hosts retain their own layout; terminal branches share one spacing and hit-offset policy. */
export function ActivityBranch(props: {
	readonly edge: Accessor<ActivityEdge | undefined>;
	readonly children: JSXNode;
}): JSXNode {
	return () => {
		const edge = props.edge();
		return edge !== undefined && !nativeRendering() ? (
			<col role="omp.activity.branch" term={{ edge }}>
				{props.children}
			</col>
		) : (
			props.children
		);
	};
}
