interface BackupPreviewFace {
	points: THREE.Vector3[]
	normal: THREE.Vector3
	color: [number, number, number]
}
interface BackupPreviewScene {
	faces: BackupPreviewFace[]
	center: THREE.Vector3
	radius: number
	forward_direction: string
}
const BACKUP_PREVIEW_MAX_FACES = 20000;

function backupPreviewVector(value: any, fallback: number[]): number[] {
	if (!Array.isArray(value) || value.length < 3) return fallback.slice();
	return [0, 1, 2].map(i => {
		let number = Number(value[i]);
		return Number.isFinite(number) ? number : fallback[i];
	})
}
function backupPreviewScale(value: any): number[] {
	if (!Array.isArray(value) || value.length < 3) return [1, 1, 1];
	return [0, 1, 2].map(i => {
		let number = Number(value[i]);
		return Number.isFinite(number) ? number : 1;
	})
}
function backupPreviewColor(element: any): [number, number, number] {
	try {
		// Textured faces are rendered without their texture, so keep them neutral
		// instead of showing the random editor marker color.
		if (element.faces && typeof element.faces == 'object') {
			for (let key in element.faces) {
				let texture = element.faces[key]?.texture;
				if (texture !== null && texture !== undefined && texture !== false) {
					return [145, 163, 186];
				}
			}
		}
	}
	catch (err) {}
	try {
		if (typeof markerColors != 'undefined' && Number.isFinite(element?.color) && markerColors.length) {
			let color = markerColors[Math.abs(element.color) % markerColors.length]?.pastel;
			let hex = typeof color == 'string' ? color.replace('#', '') : '';
			if (hex.length == 6) {
				return [
					parseInt(hex.substring(0, 2), 16),
					parseInt(hex.substring(2, 4), 16),
					parseInt(hex.substring(4, 6), 16)
				];
			}
		}
	} catch (err) {}
	return [145, 163, 186];
}
function backupPreviewMatrix(position: number[], rotation: number[], scale: number[], euler_order: any): THREE.Matrix4 {
	let deg2rad = Math.PI / 180;
	let euler = new THREE.Euler(
		rotation[0] * deg2rad,
		rotation[1] * deg2rad,
		rotation[2] * deg2rad,
		euler_order
	);
	let quaternion = new THREE.Quaternion().setFromEuler(euler);
	return new THREE.Matrix4().compose(
		new THREE.Vector3(position[0], position[1], position[2]),
		quaternion,
		new THREE.Vector3(scale[0], scale[1], scale[2])
	);
}
function backupPreviewElementMatrix(element: any, parent_world: THREE.Matrix4, parent_origin: number[], euler_order: any): THREE.Matrix4 {
	let origin = backupPreviewVector(element.origin, [0, 0, 0]);
	let rotation = backupPreviewVector(element.rotation, [0, 0, 0]);
	let scale = backupPreviewScale(element.scale);
	if (element.rescale === true) {
		let factors = rotation.map(angle => {
			angle = Math.abs(angle);
			if (angle > 45) angle = 90 - angle;
			return 1 / Math.cos(angle * Math.PI / 180);
		});
		scale = [
			scale[0] * factors[1] * factors[2],
			scale[1] * factors[0] * factors[2],
			scale[2] * factors[0] * factors[1]
		];
	}
	let position = [origin[0] - parent_origin[0], origin[1] - parent_origin[1], origin[2] - parent_origin[2]];
	return parent_world.clone().multiply(backupPreviewMatrix(position, rotation, scale, euler_order));
}
function backupPreviewGroupMatrix(group: any, parent_world: THREE.Matrix4, parent_origin: number[], euler_order: any): THREE.Matrix4 {
	let origin = backupPreviewVector(group.origin, [0, 0, 0]);
	let rotation = backupPreviewVector(group.rotation, [0, 0, 0]);
	let scale = backupPreviewScale(group.scale);
	let position = [origin[0] - parent_origin[0], origin[1] - parent_origin[1], origin[2] - parent_origin[2]];
	return parent_world.clone().multiply(backupPreviewMatrix(position, rotation, scale, euler_order));
}
function backupPreviewFaceNormal(points: THREE.Vector3[]): THREE.Vector3 {
	let normal = new THREE.Vector3();
	for (let i = 0; i < points.length; i++) {
		let a = points[i];
		let b = points[(i + 1) % points.length];
		normal.x += (a.y - b.y) * (a.z + b.z);
		normal.y += (a.z - b.z) * (a.x + b.x);
		normal.z += (a.x - b.x) * (a.y + b.y);
	}
	if (normal.lengthSq() < 1e-12) normal.set(0, 1, 0);
	else normal.normalize();
	return normal;
}
export function collectBackupPreviewScene(model: any): BackupPreviewScene | null {
	if (!model || typeof model != 'object') return null;
	let elements = Array.isArray(model.elements) ? model.elements : [];
	let groups = Array.isArray(model.groups) ? model.groups : [];
	if (!elements.length) return null;

	let format;
	try {
		format = (typeof Formats != 'undefined' && model.meta?.model_format) ? Formats[model.meta.model_format] : null;
	} catch (err) {}
	let euler_order = format?.euler_order || 'ZYX';
	let forward_direction = format?.forward_direction || '-z';

	let elements_by_uuid = new Map<string, any>();
	for (let element of elements) {
		if (element?.uuid) elements_by_uuid.set(element.uuid, element);
	}
	let groups_by_uuid = new Map<string, any>();
	for (let group of groups) {
		if (group?.uuid) groups_by_uuid.set(group.uuid, group);
	}
	let seen_elements = new Set<any>();
	let seen_groups = new Set<any>();
	let faces: BackupPreviewFace[] = [];

	function addFace(points: THREE.Vector3[], color: [number, number, number]) {
		if (points.length < 3 || faces.length >= BACKUP_PREVIEW_MAX_FACES) return;
		faces.push({points, normal: backupPreviewFaceNormal(points), color});
	}
	function addCube(element: any, world: THREE.Matrix4, color: [number, number, number]) {
		let from = backupPreviewVector(element.from, [0, 0, 0]);
		let to = backupPreviewVector(element.to, [0, 0, 0]);
		let origin = backupPreviewVector(element.origin, [0, 0, 0]);
		let inflate = Number(element.inflate);
		if (!Number.isFinite(inflate)) inflate = 0;
		let stretch = backupPreviewScale(element.stretch);
		let from_face: number[] = [], to_face: number[] = [];
		for (let axis = 0; axis < 3; axis++) {
			let low = Math.min(from[axis], to[axis]);
			let high = Math.max(from[axis], to[axis]);
			let center = (low + high) / 2;
			let half = (high - low) / 2;
			from_face[axis] = center - (half + inflate) * stretch[axis] - origin[axis];
			to_face[axis] = center + (half + inflate) * stretch[axis] - origin[axis];
		}
		let x0 = Math.min(from_face[0], to_face[0]), x1 = Math.max(from_face[0], to_face[0]);
		let y0 = Math.min(from_face[1], to_face[1]), y1 = Math.max(from_face[1], to_face[1]);
		let z0 = Math.min(from_face[2], to_face[2]), z1 = Math.max(from_face[2], to_face[2]);
		let cubes: Record<string, number[][]> = {
			west: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
			east: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
			down: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
			up: [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]],
			north: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]],
			south: [[x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1]]
		};
		for (let face_key in cubes) {
			if (element.faces && element.faces[face_key] && element.faces[face_key].texture === null) continue;
			let points = cubes[face_key].map(point => new THREE.Vector3(point[0], point[1], point[2]).applyMatrix4(world));
			addFace(points, color);
		}
	}
	function addMesh(element: any, world: THREE.Matrix4, color: [number, number, number]) {
		let vertices = element.vertices;
		let mesh_faces = element.faces;
		if (!vertices || typeof vertices != 'object' || !mesh_faces || typeof mesh_faces != 'object') return;
		for (let face_key in mesh_faces) {
			let face = mesh_faces[face_key];
			if (!face || face.texture === null || !Array.isArray(face.vertices)) continue;
			let points: THREE.Vector3[] = [];
			let valid = true;
			for (let vertex_key of face.vertices) {
				let vertex = vertices[vertex_key];
				if (!Array.isArray(vertex) || vertex.length < 3) {
					valid = false;
					break;
				}
				let x = Number(vertex[0]), y = Number(vertex[1]), z = Number(vertex[2]);
				if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
					valid = false;
					break;
				}
				points.push(new THREE.Vector3(x, y, z).applyMatrix4(world));
			}
			if (valid) addFace(points, color);
		}
	}
	function addElement(element: any, parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (!element || typeof element != 'object') return;
		let key = element.uuid || element;
		if (seen_elements.has(key)) return;
		seen_elements.add(key);
		if (element.visibility === false) return;
		let world = backupPreviewElementMatrix(element, parent_world, parent_origin, euler_order);
		let color = backupPreviewColor(element);
		if (element.type === 'mesh' || (element.vertices && element.faces && !Array.isArray(element.from))) {
			addMesh(element, world, color);
		} else if (Array.isArray(element.from) || Array.isArray(element.to)) {
			addCube(element, world, color);
		}
	}
	function addGroup(group: any, children: any[], parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (!group || typeof group != 'object') return;
		let key = group.uuid || group;
		if (seen_groups.has(key)) return;
		seen_groups.add(key);
		let origin = backupPreviewVector(group.origin, [0, 0, 0]);
		let world = backupPreviewGroupMatrix(group, parent_world, parent_origin, euler_order);
		if (Array.isArray(children)) {
			for (let child of children) addOutlinerNode(child, world, origin);
		}
	}
	function addOutlinerNode(node: any, parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (typeof node === 'string') {
			if (elements_by_uuid.has(node)) {
				addElement(elements_by_uuid.get(node), parent_world, parent_origin);
			} else if (groups_by_uuid.has(node)) {
				let group = groups_by_uuid.get(node);
				addGroup(group, Array.isArray(group.children) ? group.children : [], parent_world, parent_origin);
			}
		} else if (node && typeof node == 'object') {
			let group = (node.uuid && groups_by_uuid.get(node.uuid)) || node;
			let children = Array.isArray(node.children) ? node.children : (Array.isArray(group.children) ? group.children : []);
			addGroup(group, children, parent_world, parent_origin);
		}
	}

	let root_world = new THREE.Matrix4();
	if (Array.isArray(model.outliner)) {
		for (let node of model.outliner) addOutlinerNode(node, root_world, [0, 0, 0]);
	}
	// Groups that are not referenced by the outliner (old backups) may still carry nested children
	for (let group of groups) {
		if (!seen_groups.has(group.uuid || group) && Array.isArray(group.children)) {
			addGroup(group, group.children, root_world, [0, 0, 0]);
		}
	}
	// If the outliner is missing or damaged, still render elements that were not reached
	for (let element of elements) {
		if (!seen_elements.has(element.uuid || element)) addElement(element, root_world, [0, 0, 0]);
	}
	if (!faces.length) return null;

	let bounds = new THREE.Box3();
	for (let face of faces) {
		for (let point of face.points) bounds.expandByPoint(point);
	}
	if (bounds.isEmpty()) return null;
	let center = bounds.getCenter(new THREE.Vector3());
	let radius = bounds.getSize(new THREE.Vector3()).length() / 2;
	if (!Number.isFinite(radius) || radius <= 1e-6) return null;
	return {faces, center, radius, forward_direction};
}
export function renderBackupPreviewScene(canvas: HTMLCanvasElement, scene: BackupPreviewScene) {
	let context = canvas.getContext('2d');
	if (!context) throw new Error('2D canvas context is unavailable');
	let width = canvas.width, height = canvas.height;
	context.clearRect(0, 0, width, height);
	if (!width || !height) return;
	let camera_offsets: Record<string, number[]> = {
		'-z': [-40, 20, -40],
		'+z': [40, 20, 40],
		'-x': [-40, 20, 40],
		'+x': [40, 20, -40]
	};
	let offset = camera_offsets[scene.forward_direction] || camera_offsets['-z'];
	let camera_direction = new THREE.Vector3(offset[0], offset[1], offset[2]).normalize();
	let fov = 45 * Math.PI / 180;
	let aspect = width / height;
	let half_height_angle = Math.atan(Math.tan(fov / 2) * aspect);
	let distance = scene.radius / Math.sin(Math.min(fov / 2, half_height_angle)) * 1.06;
	let camera_position = scene.center.clone().add(camera_direction.clone().multiplyScalar(distance));
	let view_direction = scene.center.clone().sub(camera_position).normalize();
	let right = new THREE.Vector3().crossVectors(view_direction, new THREE.Vector3(0, 1, 0));
	if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
	else right.normalize();
	let up = new THREE.Vector3().crossVectors(right, view_direction).normalize();
	let focal = (height / 2) / Math.tan(fov / 2);
	let light = new THREE.Vector3(-0.45, 0.8, -0.35).normalize();
	let projected: {points: number[][], depth: number, fill: string}[] = [];
	for (let face of scene.faces) {
		let points: number[][] = [];
		let depth_sum = 0;
		let visible = true;
		for (let point of face.points) {
			let relative = point.clone().sub(camera_position);
			let depth = relative.dot(view_direction);
			if (!(depth > 0.0001)) {
				visible = false;
				break;
			}
			let x = relative.dot(right);
			let y = relative.dot(up);
			points.push([width / 2 + x * focal / depth, height / 2 - y * focal / depth]);
			depth_sum += depth;
		}
		if (!visible || points.length < 3) continue;
		let shade = 0.55 + 0.45 * Math.abs(face.normal.dot(light));
		let fill = 'rgb(' + Math.round(face.color[0] * shade) + ',' + Math.round(face.color[1] * shade) + ',' + Math.round(face.color[2] * shade) + ')';
		projected.push({points, depth: depth_sum / points.length, fill});
	}
	projected.sort((a, b) => b.depth - a.depth);
	context.lineJoin = 'round';
	context.lineWidth = 1;
	context.strokeStyle = 'rgba(20, 28, 40, 0.28)';
	for (let face of projected) {
		context.beginPath();
		context.moveTo(face.points[0][0], face.points[0][1]);
		for (let i = 1; i < face.points.length; i++) {
			context.lineTo(face.points[i][0], face.points[i][1]);
		}
		context.closePath();
		context.fillStyle = face.fill;
		context.fill();
		context.stroke();
	}
}
