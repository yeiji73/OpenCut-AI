"use client";

import { useEffect } from "react";

/**
 * Prevents React DOM reconciliation crashes (NotFoundError on removeChild / insertBefore)
 * caused by browser auto-translation (e.g. Google Translate) or extensions mutating text nodes.
 */
export function DomTranslateGuard() {
	useEffect(() => {
		if (typeof Node === "undefined") return;
		const win = window as unknown as Record<string, unknown>;
		if (win.__opencutDomTranslateGuardInstalled) return;
		win.__opencutDomTranslateGuardInstalled = true;

		const originalRemoveChild = Node.prototype.removeChild;
		Node.prototype.removeChild = function <T extends Node>(child: T): T {
			if (child && child.parentNode !== this) {
				return child;
			}
			return originalRemoveChild.call(this, child) as T;
		};

		const originalInsertBefore = Node.prototype.insertBefore;
		Node.prototype.insertBefore = function <T extends Node>(
			newNode: T,
			referenceNode: Node | null,
		): T {
			if (referenceNode && referenceNode.parentNode !== this) {
				return newNode;
			}
			return originalInsertBefore.call(this, newNode, referenceNode) as T;
		};
	}, []);

	return null;
}
