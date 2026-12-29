//! Find the screen in a camera picture and turn it into a flat, straight
//! picture of just the screen, as if photographed head-on.
//!
//! The screen's border is four long straight edges. Of the strongest
//! straight lines in the picture, the two across and two upright that
//! enclose the largest plausible quadrilateral whose sides really run along
//! edges in the picture (not lines that merely cross) are the screen.

use image::imageops::FilterType;
use image::{
    GrayImage,
    Rgb,
    RgbImage,
};
use imageproc::distance_transform::Norm;
use imageproc::edges::canny;
use imageproc::geometric_transformations::{
    warp_into,
    Interpolation,
    Projection,
};
use imageproc::morphology::dilate;

/// Width the search runs at: enough for a screen's outline, and quick.
const SEARCH_WIDTH: u32 = 800;
/// The screen covers at least this share of the picture.
const MIN_SHARE: f32 = 0.08;
/// At least this share of the four sides runs along edges in the picture.
const MIN_SUPPORT: f32 = 0.7;
/// Lines tried for each pair of opposite sides.
const LINES_PER_SIDE: usize = 16;

/// Corners in picture pixels: top left, top right, bottom right, bottom left.
pub type Quad = [(f32, f32); 4];

/// The screen's corners in `picture`, if a screen is found.
pub fn find(picture: &RgbImage) -> Option<Quad> {
    let scale = SEARCH_WIDTH as f32 / picture.width() as f32;
    let small = image::imageops::resize(
        picture,
        SEARCH_WIDTH,
        (picture.height() as f32 * scale).round() as u32,
        FilterType::Triangle,
    );
    let gray: GrayImage = image::imageops::grayscale(&small);
    let gray = imageproc::filter::gaussian_blur_f32(&gray, 1.5);
    let short_side = gray.width().min(gray.height()) as f32;
    let area = (gray.width() * gray.height()) as f32;
    // A dark screen in a dark room has faint edges: try gentler thresholds too.
    for (low, high) in [(40.0, 100.0), (20.0, 60.0), (10.0, 30.0)] {
        let edges = canny(&gray, low, high);
        let near = dilate(&edges, Norm::LInf, 3);
        let lines = strongest_lines(&edges, LINES_PER_SIDE);
        let across: Vec<&Line> = lines.iter().filter(|l| (l.angle - 90.0).abs() <= 35.0).collect();
        let upright: Vec<&Line> = lines.iter().filter(|l| l.angle <= 35.0 || l.angle >= 145.0).collect();
        let mut best: Option<(f32, Quad)> = None;
        for (i, top) in across.iter().enumerate() {
            for bottom in &across[i + 1..] {
                for (j, left) in upright.iter().enumerate() {
                    for right in &upright[j + 1..] {
                        let Some(quad) = quad_from(top, bottom, left, right) else { continue };
                        let quad_area = polygon_area(&quad);
                        if quad_area < MIN_SHARE * area || !plausible(&quad, short_side) {
                            continue;
                        }
                        let support = support(&near, &quad);
                        if support < MIN_SUPPORT {
                            continue;
                        }
                        let score = quad_area * support * support;
                        if best.is_none_or(|(b, _)| score > b) {
                            best = Some((score, quad));
                        }
                    }
                }
            }
        }
        if let Some((_, quad)) = best {
            return Some(quad.map(|(x, y)| (x / scale, y / scale)));
        }
    }
    None
}

/// A straight line: x cos(angle) + y sin(angle) = r.
struct Line {
    r: f32,
    angle: f32,
}

/// The `count` straight lines with the most edge pixels on them, each the
/// strongest in its neighbourhood, in both orientations.
fn strongest_lines(edges: &GrayImage, count: usize) -> Vec<Line> {
    let (w, h) = edges.dimensions();
    let rmax = ((w * w + h * h) as f32).sqrt() as i32;
    let rows = (2 * rmax + 1) as usize;
    let mut votes = vec![0u32; 180 * rows];
    let trig: Vec<(f32, f32)> = (0..180).map(|d| (d as f32).to_radians().sin_cos()).collect();
    for (x, y, p) in edges.enumerate_pixels() {
        if p[0] == 0 {
            continue;
        }
        for (a, (sin, cos)) in trig.iter().enumerate() {
            let r = (x as f32 * cos + y as f32 * sin).round() as i32 + rmax;
            votes[a * rows + r as usize] += 1;
        }
    }
    let mut peaks = Vec::new();
    let (ra, rr) = (4i32, 8i32);
    for a in 0..180i32 {
        for r in 0..rows as i32 {
            let v = votes[a as usize * rows + r as usize];
            if v < 40 {
                continue;
            }
            let mut top = true;
            'scan: for da in -ra..=ra {
                for dr in -rr..=rr {
                    let (na, nr) = ((a + da).rem_euclid(180), r + dr);
                    if nr < 0 || nr >= rows as i32 || (da, dr) == (0, 0) {
                        continue;
                    }
                    let n = votes[na as usize * rows + nr as usize];
                    if n > v || (n == v && (da, dr) < (0, 0)) {
                        top = false;
                        break 'scan;
                    }
                }
            }
            if top {
                peaks.push((v, Line { r: (r - rmax) as f32, angle: a as f32 }));
            }
        }
    }
    peaks.sort_by_key(|p| std::cmp::Reverse(p.0));
    let mut across = 0;
    let mut upright = 0;
    peaks
        .into_iter()
        .filter_map(|(_, line)| {
            let pick = if (line.angle - 90.0).abs() <= 35.0 { &mut across } else { &mut upright };
            *pick += 1;
            (*pick <= count).then_some(line)
        })
        .collect()
}

fn intersect(a: &Line, b: &Line) -> Option<(f32, f32)> {
    let (sa, ca) = a.angle.to_radians().sin_cos();
    let (sb, cb) = b.angle.to_radians().sin_cos();
    let det = ca * sb - sa * cb;
    if det.abs() < 1e-3 {
        return None;
    }
    Some(((a.r * sb - b.r * sa) / det, (ca * b.r - cb * a.r) / det))
}

/// The quadrilateral the four lines enclose, corners in order.
fn quad_from(one: &Line, two: &Line, three: &Line, four: &Line) -> Option<Quad> {
    let points = [intersect(one, three)?, intersect(one, four)?, intersect(two, three)?, intersect(two, four)?];
    let pick =
        |score: &dyn Fn(&(f32, f32)) -> f32| *points.iter().max_by(|a, b| score(a).total_cmp(&score(b))).unwrap();
    let quad = [pick(&|p| -p.0 - p.1), pick(&|p| p.0 - p.1), pick(&|p| p.0 + p.1), pick(&|p| -p.0 + p.1)];
    // Four different corners, or the lines cross in a bow tie.
    for i in 0..4 {
        for j in i + 1..4 {
            if distance(quad[i], quad[j]) < 1.0 {
                return None;
            }
        }
    }
    Some(quad)
}

/// The share of the quadrilateral's sides that run along edges.
fn support(edges: &GrayImage, quad: &Quad) -> f32 {
    let (mut on, mut all) = (0u32, 0u32);
    for i in 0..4 {
        let (a, b) = (quad[i], quad[(i + 1) % 4]);
        let steps = distance(a, b).max(1.0) as u32;
        for s in 0..=steps {
            let t = s as f32 / steps as f32;
            let (x, y) = ((a.0 + (b.0 - a.0) * t) as i64, (a.1 + (b.1 - a.1) * t) as i64);
            all += 1;
            let near = x >= 0
                && y >= 0
                && (x as u32) < edges.width()
                && (y as u32) < edges.height()
                && edges.get_pixel(x as u32, y as u32)[0] > 0;
            if near {
                on += 1;
            }
        }
    }
    on as f32 / all.max(1) as f32
}

/// A screen seen at an angle: sides not too short, corners not too sharp.
fn plausible(quad: &Quad, short_side: f32) -> bool {
    (0..4).all(|i| {
        let (prev, here, next) = (quad[(i + 3) % 4], quad[i], quad[(i + 1) % 4]);
        let (ax, ay) = (prev.0 - here.0, prev.1 - here.1);
        let (bx, by) = (next.0 - here.0, next.1 - here.1);
        let (la, lb) = ((ax * ax + ay * ay).sqrt(), (bx * bx + by * by).sqrt());
        if la < 0.25 * short_side || lb < 0.25 * short_side {
            return false;
        }
        let angle = ((ax * bx + ay * by) / (la * lb)).clamp(-1.0, 1.0).acos().to_degrees();
        (55.0..=125.0).contains(&angle)
    })
}

fn polygon_area(quad: &Quad) -> f32 {
    let mut twice = 0.0;
    for i in 0..4 {
        let (a, b) = (quad[i], quad[(i + 1) % 4]);
        twice += a.0 * b.1 - b.0 * a.1;
    }
    twice.abs() / 2.0
}

fn distance(a: (f32, f32), b: (f32, f32)) -> f32 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

/// The part of `picture` inside `quad`, flattened to a rectangle.
pub fn flatten(picture: &RgbImage, quad: Quad) -> Option<RgbImage> {
    let [tl, tr, br, bl] = quad;
    let width = distance(tl, tr).max(distance(bl, br)).round();
    let height = distance(tl, bl).max(distance(tr, br)).round();
    if width < 16.0 || height < 16.0 {
        return None;
    }
    let to = [(0.0, 0.0), (width - 1.0, 0.0), (width - 1.0, height - 1.0), (0.0, height - 1.0)];
    let projection = Projection::from_control_points(quad, to)?;
    let mut out = RgbImage::new(width as u32, height as u32);
    warp_into(picture, &projection, Interpolation::Bicubic, Rgb([0, 0, 0]), &mut out);
    Some(out)
}

/// `picture` with `quad` drawn on it, to check what was found.
pub fn outline(picture: &RgbImage, quad: Quad) -> RgbImage {
    let mut out = picture.clone();
    for i in 0..4 {
        let (a, b) = (quad[i], quad[(i + 1) % 4]);
        for d in -2..=2 {
            let shift = d as f32;
            imageproc::drawing::draw_line_segment_mut(
                &mut out,
                (a.0 + shift, a.1 + shift),
                (b.0 + shift, b.1 + shift),
                Rgb([255, 40, 160]),
            );
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use imageproc::drawing::draw_polygon_mut;
    use imageproc::point::Point;

    use super::*;

    #[test]
    fn finds_a_tilted_screen() {
        // A bright screen seen from the side, on a dark, cluttered desk.
        let mut picture = RgbImage::from_pixel(1600, 900, Rgb([40, 32, 28]));
        imageproc::drawing::draw_filled_circle_mut(&mut picture, (150, 700), 120, Rgb([200, 90, 40]));
        let corners = [(420, 140), (1280, 190), (1230, 780), (380, 720)];
        let polygon: Vec<Point<i32>> = corners.iter().map(|&(x, y)| Point::new(x, y)).collect();
        draw_polygon_mut(&mut picture, &polygon, Rgb([210, 215, 220]));
        let quad = find(&picture).expect("a screen");
        for (found, want) in quad.iter().zip(corners) {
            assert!(distance(*found, (want.0 as f32, want.1 as f32)) < 12.0, "{found:?} vs {want:?}");
        }
        let flat = flatten(&picture, quad).unwrap();
        assert!(flat.width() > 800 && flat.height() > 500);
    }

    #[test]
    fn no_screen_no_guess() {
        let mut picture = RgbImage::from_pixel(1200, 800, Rgb([90, 80, 70]));
        imageproc::drawing::draw_filled_circle_mut(&mut picture, (600, 400), 250, Rgb([20, 20, 20]));
        assert!(find(&picture).is_none());
    }
}
