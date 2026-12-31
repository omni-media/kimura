import {
	Container,
	Point,
	FederatedPointerEvent,
	Rectangle,
	Matrix,
	Ticker,
	Graphics,
	ContainerChild
} from 'pixi.js'

import {Wireframe} from './parts/wireframe.js'
import {HandleKind, Handle, Side} from './parts/handle.js'
import {AlignGuidelines} from './parts/align_guidelines.js'


const isSide = (h: string): h is Side => h.startsWith('m')

/** Total world-space change since pointer down. Rotation is in radians. */
export type TransformDelta = {
	matrix: Matrix
	rotation: number
	scale: [number, number]
}

export class Kimura extends Container {
	#group: Container[] = []
	wireframe = new Wireframe()
	isDragging = false
	lastPointer = new Point()
	activeHandle: HandleKind | null = null
	guidelines
	stageWidth: number
	stageHeight: number

	#handles: Record<string, Handle>
	#childStart = new Map<Container, Matrix>()
	#previousMasks = new Map<Container, Container>()
	#pivotWorld = new Point()
	#matrix = new Matrix()
	#delta?: TransformDelta
	#angle = 0
	#lastAngle = 0
	#overlayScale = 1

	#opBounds = new Rectangle()
	#scalePivotLocal = new Point()

	#unclippedLocal = new Rectangle()    // scaled-but-not-cropped max
	#unclippedAtOp = new Rectangle()     // snapshot at op begin
	#clippedLocal = new Rectangle()      // current crop

	#maskG = new Graphics()
	#minClipW = 1
	#minClipH = 1

	constructor(private opts: {
		stage: Container<ContainerChild>
		onTransform?: (delta: TransformDelta) => void
		centeredScaling?: boolean
		preserveAspectRatio?: boolean
	}) {
		super()
		this.eventMode = 'static'
		this.stageWidth = this.opts.stage.width
		this.stageHeight = this.opts.stage.height
		this.guidelines = new AlignGuidelines({stage: this.opts.stage, kimura: this})
		this.guidelines.init()

		const cb = {
			beginDrag: (h: HandleKind, s: Point) => this.#beginHandleDrag(h, s),
			updateDrag: (h: HandleKind, p: Point) => this.#updateDrag(h, p),
			endDrag: () => this.#endDrag()
		}

		this.#handles = {
			tl: new Handle('tl', 'nwse-resize', cb),
			tr: new Handle('tr', 'nesw-resize', cb),
			bl: new Handle('bl', 'nesw-resize', cb),
			br: new Handle('br', 'nwse-resize', cb),
			ml: new Handle('ml', 'ew-resize', cb),
			mr: new Handle('mr', 'ew-resize', cb),
			mt: new Handle('mt', 'ns-resize', cb),
			mb: new Handle('mb', 'ns-resize', cb),
			rot: new Handle('rot', 'crosshair', {
				beginDrag: (_c, s) => this.#beginRotateDrag(s),
				updateDrag: (_c, p) => this.#rotate(p),
				endDrag: () => this.#endDrag()
			})
		}

		this.addChild(this.wireframe, this.#maskG, ...Object.values(this.#handles))
		this.#bindEvents()
		this.on('globalpointermove', (e) => {
			if (this.activeObject && this.isDragging && !this.activeHandle) {
				this.guidelines.on_object_move_or_scale(e)
				this.guidelines.render()
			}
		})
		Ticker.shared.addOnce(() => this.#initBounds())
	}

	get activeObject() {
		return this.group[0]
	}

	get centeredScaling() {
		return this.opts.centeredScaling ?? true
	}

	set centeredScaling(value: boolean) {
		this.opts.centeredScaling = value
	}

	get preserveAspectRatio() {
		return this.opts.preserveAspectRatio ?? true
	}

	set preserveAspectRatio(value: boolean) {
		this.opts.preserveAspectRatio = value
	}

	get group() { return this.#group }

	set group(items: Container[]) {
		for (const obj of this.#group) {
			if (obj.mask === this.#maskG)
				obj.mask = null

			const previousMask = this.#previousMasks.get(obj)
			if (previousMask) {
				if (previousMask.parent !== obj)
					obj.addChild(previousMask)
				obj.mask = previousMask
				this.#previousMasks.delete(obj)
			}
		}

		for (const obj of items) {
			const previousMask = obj.mask
			if (previousMask && previousMask instanceof Container && previousMask !== this.#maskG) {
				obj.mask = null
				previousMask.removeFromParent()
				this.#previousMasks.set(obj, previousMask)
			}
		}

		if (this.isDragging && this.#group[0] !== items[0]) {
			this.#delta = undefined
			this.#endDrag()
		}
		this.#group = items
		if (items.length > 0) {
			this.#initBounds()
		} else {
			this.wireframe.clear() 
			this.#maskG.clear()
		}
	}

	get worldCenter() {
		return this.#pivotWorld.clone()
	}

	setOverlayScale(scale: number) {
		if (scale === this.#overlayScale) return
		this.#overlayScale = scale
		for (const handle of Object.values(this.#handles))
			handle.scale.set(scale)
		if (this.#group.length)
			this.wireframe.draw(this.#clippedLocal, scale)
	}

	get crop(): [top: number, right: number, bottom: number, left: number] {
		const max = this.#unclippedLocal
		const clip = this.#clippedLocal
		const maxRight = max.x + max.width
		const maxBottom = max.y + max.height
		const clipRight = clip.x + clip.width
		const clipBottom = clip.y + clip.height

		return [
			max.height === 0 ? 0 : (clip.y - max.y) / max.height,
			max.width === 0 ? 0 : (maxRight - clipRight) / max.width,
			max.height === 0 ? 0 : (maxBottom - clipBottom) / max.height,
			max.width === 0 ? 0 : (clip.x - max.x) / max.width,
		]
	}

	set crop([top, right, bottom, left]: [top: number, right: number, bottom: number, left: number]) {
		const max = this.#unclippedLocal
		this.#clippedLocal.copyFrom(new Rectangle(
			max.x + max.width * left,
			max.y + max.height * top,
			max.width * Math.max(0, 1 - left - right),
			max.height * Math.max(0, 1 - top - bottom),
		))
		this.#clampRectToMax(this.#clippedLocal, this.#unclippedLocal)
		this.#refresh()
	}

	applyWorldDelta(matrix: Matrix) {
		if (this.#delta && !this.activeHandle) this.#delta.matrix.prepend(matrix)
		this.#applyWorldDelta(matrix)
		this.#pivotWorld.copyFrom(matrix.apply(this.#pivotWorld))
		this.#refresh()
	}

	#bindEvents() {
		this.on('pointerdown', this.#onDown)
		this.opts.stage.on('pointerup', this.#onUp)
		this.opts.stage.on('pointerupoutside', this.#onUp)
		this.once('destroyed', () => {
			this.opts.stage.off('pointerup', this.#onUp)
			this.opts.stage.off('pointerupoutside', this.#onUp)
		})
		this.on('globalpointermove', this.#onMove)
	}

	#initBounds() {
		const {angle, pivot, bounds} = this.#computeFrame()
		this.#angle = angle
		this.#pivotWorld.copyFrom(pivot)
		this.#unclippedLocal.copyFrom(bounds)
		this.#clippedLocal.copyFrom(bounds)

		this.#refresh()
	}

	#computeFrame() {
		const object = this.#group.length === 1 ? this.#group[0] : undefined
		const bounds = object?.getLocalBounds() ?? this.#computeWorldAABB()
		const matrix = object?.getGlobalTransform()
		const center = new Point(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
		const width = bounds.width * (matrix ? Math.hypot(matrix.a, matrix.b) : 1)
		const height = bounds.height * (matrix ? Math.hypot(matrix.c, matrix.d) : 1)

		return {
			angle: matrix ? Math.atan2(matrix.b, matrix.a) : 0,
			pivot: matrix?.apply(center) ?? center,
			bounds: new Rectangle(-width / 2, -height / 2, width, height),
		}
	}

	#onDown = (e: FederatedPointerEvent) => {
		if (e.target instanceof Handle) return
		this.isDragging = true
		this.#delta = {matrix: new Matrix(), rotation: 0, scale: [1, 1]}
		this.#childStart.clear()
		this.lastPointer.copyFrom(e.global)
		this.cursor = 'grabbing'
	}

	#onUp = () => {
		if (this.isDragging && !this.activeHandle) this.#endDrag()
	}

	#onMove = (e: FederatedPointerEvent) => {
		if (e.target instanceof Handle) return
		if (!this.isDragging || this.activeHandle || !this.parent) return

		const dx = e.global.x - this.lastPointer.x
		const dy = e.global.y - this.lastPointer.y
		this.applyWorldDelta(this.#matrix.identity().translate(dx, dy))
		this.lastPointer.copyFrom(e.global)
	}

	#beginHandleDrag(handle: HandleKind, _start: Point) {
		this.isDragging = true
		this.activeHandle = handle
		this.guidelines.reset()
		this.#snapshotTransforms()

		this.rotation = this.#angle
		this.#opBounds.copyFrom(this.#clippedLocal)
		this.#unclippedAtOp.copyFrom(this.#unclippedLocal)

		if (!isSide(handle))
			this.#setScalePivot(handle)
	}

	#updateDrag(handle: HandleKind, pos: Point) {
		if (!this.isDragging || this.activeHandle !== handle) return
		if (isSide(handle)) this.#clipEdge(handle, pos)
		else this.#scale(handle, pos)
	}

	#scale(handle: HandleKind, global: Point) {
		const pivotLocal = this.#scalePivotLocal
		const pivotWorld = this.toGlobal(pivotLocal)
		let proposed = this.#proposeScaledRect(handle, this.toLocal(global), pivotLocal, this.#opBounds)
		const corner = new Point(
			handle.endsWith('l') ? proposed.x : proposed.x + proposed.width,
			handle.startsWith('t') ? proposed.y : proposed.y + proposed.height,
		)
		const snapped = this.guidelines.snapScalePoint(
			this.toGlobal(corner),
			pivotWorld,
			this.preserveAspectRatio,
		)
		proposed = this.#proposeScaledRect(handle, this.toLocal(snapped), pivotLocal, this.#opBounds)

		const sx = proposed.width / this.#opBounds.width
		const sy = proposed.height / this.#opBounds.height

		const matrix = this.#deltaScale(pivotWorld, this.#angle, sx, sy)
		this.#delta = {matrix, rotation: 0, scale: [sx, sy]}
		this.#applyWorldDelta(matrix)

		this.#unclippedLocal.copyFrom(this.#scaleRectAbout(this.#unclippedAtOp, pivotLocal, sx, sy))
		this.#setCrop(proposed)
	}

	#clipEdge(handle: Side, global: Point) {
		const p = this.toLocal(global)
		const s = this.#clippedLocal

		// mutate s in place
		if (handle === 'ml') {
			const right = s.x + s.width
			const newLeft = Math.min(p.x, right - this.#minClipW)
			s.width = right - newLeft
			s.x = newLeft
		} else if (handle === 'mr') {
			s.width = Math.max(this.#minClipW, p.x - s.x)
		} else if (handle === 'mt') {
			const bottom = s.y + s.height
			const newTop = Math.min(p.y, bottom - this.#minClipH)
			s.height = bottom - newTop
			s.y = newTop
		} else { // mb
			s.height = Math.max(this.#minClipH, p.y - s.y)
		}

		this.#clampRectToMax(s, this.#unclippedLocal)
		this.#refresh()
	}

	#beginRotateDrag(start: Point) {
		this.isDragging = true
		this.activeHandle = 'rot'
		this.#snapshotTransforms()
		this.#lastAngle = Math.atan2(start.y - this.#pivotWorld.y, start.x - this.#pivotWorld.x)
	}

	#snapshotTransforms() {
		this.#childStart.clear()
		for (const c of this.#group) {
			c.updateLocalTransform()
			this.#childStart.set(c, c.localTransform.clone())
		}
	}

	#rotate(global: Point) {
		if (!this.isDragging || this.activeHandle !== 'rot') return
		const now = Math.atan2(global.y - this.#pivotWorld.y, global.x - this.#pivotWorld.x)
		const step = now - this.#lastAngle
		const da = (this.#delta?.rotation ?? 0) + Math.atan2(Math.sin(step), Math.cos(step))
		this.#lastAngle = now
		const live = this.#angle + da
		const matrix = this.#deltaRotate(this.#pivotWorld, da)
		this.#delta = {matrix, rotation: da, scale: [1, 1]}
		this.#applyWorldDelta(matrix)
		this.rotation = live
		this.#refresh(live)
	}

	#endDrag() {
		this.isDragging = false
		this.cursor = 'default'
		this.#angle = this.rotation
		this.activeHandle = null
		this.#childStart.clear()
		this.guidelines.reset()
		this.#refresh(this.#angle)
		const delta = this.#delta
		this.#delta = undefined
		if (delta && (delta.rotation || !delta.matrix.equals(Matrix.IDENTITY)))
			this.opts.onTransform?.({...delta, matrix: delta.matrix.clone()})
	}

	#computeWorldAABB() {
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
		for (const obj of this.#group) {
			const b = obj.getBounds()
			minX = Math.min(minX, b.x)
			minY = Math.min(minY, b.y)
			maxX = Math.max(maxX, b.x + b.width)
			maxY = Math.max(maxY, b.y + b.height)
		}
		return new Rectangle(minX, minY, maxX - minX, maxY - minY)
	}

	#refresh(angle: number = this.#angle) {
		if (this.parent) this.position.copyFrom(this.parent.toLocal(this.#pivotWorld))
		this.rotation = angle

		const r = this.#clippedLocal
		this.wireframe.draw(r, this.#overlayScale)

		const cx = r.x + r.width / 2
		const cy = r.y + r.height / 2

		this.#handles.tl.position.set(r.x, r.y)
		this.#handles.tr.position.set(r.x + r.width, r.y)
		this.#handles.bl.position.set(r.x, r.y + r.height)
		this.#handles.br.position.set(r.x + r.width, r.y + r.height)

		this.#handles.ml.position.set(r.x, cy)
		this.#handles.mr.position.set(r.x + r.width, cy)
		this.#handles.mt.position.set(cx, r.y)
		this.#handles.mb.position.set(cx, r.y + r.height)
		this.#handles.rot.position.set(cx, r.y - 30)

		this.#maskG.clear()
		this.#maskG.beginFill(0xffffff)
		this.#maskG.drawRect(r.x, r.y, r.width, r.height)
		this.#maskG.endFill()

		for (const o of this.#group)
			o.mask = this.#maskG
	}

	// helpers

	#setScalePivot(handle: HandleKind) {
		const s = this.#opBounds
		if (this.centeredScaling) {
			this.#scalePivotLocal.set(s.x + s.width / 2, s.y + s.height / 2)
			return
		}
		if (handle === 'tl') this.#scalePivotLocal.set(s.x + s.width, s.y + s.height)
		else if (handle === 'tr') this.#scalePivotLocal.set(s.x, s.y + s.height)
		else if (handle === 'bl') this.#scalePivotLocal.set(s.x + s.width, s.y)
		else this.#scalePivotLocal.set(s.x, s.y)
	}

	#proposeScaledRect(handle: HandleKind, p: Point, pivot: Point, start: Rectangle) {
		if (this.preserveAspectRatio) {
			const cornerX = handle.endsWith('l') ? start.x : start.x + start.width
			const cornerY = handle.startsWith('t') ? start.y : start.y + start.height
			const startX = cornerX - pivot.x
			const startY = cornerY - pivot.y
			const pointerX = p.x - pivot.x
			const pointerY = p.y - pivot.y
			const projectedScale = (pointerX * startX + pointerY * startY) /
				(startX * startX + startY * startY)
			const minimumScale = Math.max(
				this.#minClipW / start.width,
				this.#minClipH / start.height,
			)
			const scale = Math.max(minimumScale, projectedScale)
			return this.#scaleRectAbout(start, pivot, scale, scale)
		}

		if (this.centeredScaling) {
			const w = Math.max(this.#minClipW, Math.abs(p.x - pivot.x) * 2)
			const h = Math.max(this.#minClipH, Math.abs(p.y - pivot.y) * 2)
			return new Rectangle(pivot.x - w / 2, pivot.y - h / 2, w, h)
		}
		if (handle === 'tl') {
			const left = Math.min(p.x, pivot.x - this.#minClipW)
			const top = Math.min(p.y, pivot.y - this.#minClipH)
			return new Rectangle(left, top, pivot.x - left, pivot.y - top)
		}
		if (handle === 'tr') {
			const right = Math.max(p.x, pivot.x + this.#minClipW)
			const top = Math.min(p.y, pivot.y - this.#minClipH)
			return new Rectangle(pivot.x, top, right - pivot.x, pivot.y - top)
		}
		if (handle === 'bl') {
			const left = Math.min(p.x, pivot.x - this.#minClipW)
			const bottom = Math.max(p.y, pivot.y + this.#minClipH)
			return new Rectangle(left, pivot.y, pivot.x - left, bottom - pivot.y)
		}
		const right = Math.max(p.x, pivot.x + this.#minClipW)
		const bottom = Math.max(p.y, pivot.y + this.#minClipH)
		return new Rectangle(pivot.x, pivot.y, right - pivot.x, bottom - pivot.y)
	}

	#scaleRectAbout(src: Rectangle, pivot: Point, sx: number, sy: number) {
		const left = pivot.x + (src.x - pivot.x) * sx
		const top = pivot.y + (src.y - pivot.y) * sy
		const right = pivot.x + (src.x + src.width - pivot.x) * sx
		const bottom = pivot.y + (src.y + src.height - pivot.y) * sy
		const x = Math.min(left, right)
		const y = Math.min(top, bottom)
		const w = Math.max(this.#minClipW, Math.abs(right - left))
		const h = Math.max(this.#minClipH, Math.abs(bottom - top))
		return new Rectangle(x, y, w, h)
	}

	#deltaScale(pivotWorld: Point, angle: number, sx: number, sy: number) {
		return this.#matrix.identity()
			.translate(-pivotWorld.x, -pivotWorld.y)
			.rotate(-angle)
			.scale(sx, sy)
			.rotate(angle)
			.translate(pivotWorld.x, pivotWorld.y)
	}

	#deltaRotate(pivotWorld: Point, da: number) {
		return this.#matrix.identity()
			.translate(-pivotWorld.x, -pivotWorld.y)
			.rotate(da)
			.translate(pivotWorld.x, pivotWorld.y)
	}

	#applyWorldDelta(worldDelta: Matrix) {
		for (const c of this.#group) {
			if (!c.parent) continue
			c.updateLocalTransform()
			const start = this.#childStart.get(c) ?? c.localTransform
			const parent = c.parent.getGlobalTransform()
			const newLocal = parent.clone().invert().append(worldDelta).append(parent).append(start)
			c.setFromMatrix(newLocal)
			c.updateLocalTransform()
		}
	}

	#setCrop(r: Rectangle) {
		this.#clippedLocal.copyFrom(r)
		this.#clampRectToMax(this.#clippedLocal, this.#unclippedLocal)
		this.#refresh()
	}

	#clampRectToMax(s: Rectangle, max: Rectangle) {
		if (s.x < max.x) {
			const d = max.x - s.x
			s.x = max.x
			s.width = Math.max(this.#minClipW, s.width - d)
		}
		if (s.y < max.y) {
			const d = max.y - s.y
			s.y = max.y
			s.height = Math.max(this.#minClipH, s.height - d)
		}
		const maxRight = max.x + max.width
		if (s.x + s.width > maxRight) s.width = Math.max(this.#minClipW, maxRight - s.x)
		const maxBottom = max.y + max.height
		if (s.y + s.height > maxBottom) s.height = Math.max(this.#minClipH, maxBottom - s.y)
	}
}
