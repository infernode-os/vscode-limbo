implement Spiro;

# A spirograph that draws itself: a pen on a wheel rolling inside a ring.
#
# Open it in VS Code with limbo.root set to your InferNode tree and press
# Run (or F5 to debug: a breakpoint in the loop stops the drawing). It
# needs an emu with a display (the SDL3 build); limbo.emu.args can give
# its window a size, as "-g800x600". Change wheel or pen and run it again.

include "sys.m";
	sys: Sys;
include "draw.m";
	draw: Draw;
	Display, Image, Point, Rect: import draw;
include "math.m";
	math: Math;

Spiro: module
{
	PATH:	con "/dis/examples/spiro.dis";
	init:	fn(ctxt: ref Draw->Context, args: list of string);
};

ring := 96;	# teeth on the ring
wheel := 30;	# teeth on the wheel rolling inside it
pen := 0.8;	# how far out on the wheel the pen is

init(ctxt: ref Draw->Context, nil: list of string)
{
	sys = load Sys Sys->PATH;
	draw = load Draw Draw->PATH;
	math = load Math Math->PATH;

	disp: ref Display;
	if(ctxt != nil)
		disp = ctxt.display;
	else
		disp = Display.allocate(nil);
	screen := disp.image;
	screen.draw(screen.r, disp.black, nil, (0, 0));

	colours := array[360] of ref Image;
	for(i := 0; i < 360; i++)
		colours[i] = hue(disp, i);

	c := screen.r.min.add(screen.r.max).div(2);
	size := real (screen.r.dy() * 9 / 20);
	for(;;){
		turns := wheel / gcd(ring, wheel);
		last := point(c, size, 0.0);
		for(step := 1; step <= turns * 400; step++){
			t := real step * 2.0 * Math->Pi / 400.0;
			p := point(c, size, t);
			screen.line(last, p, Draw->Endsquare, Draw->Endsquare, 1, colours[step/2 % 360], (0, 0));
			last = p;
			if(step % 8 == 0){
				screen.flush(Draw->Flushnow);
				sys->sleep(10);
			}
		}
		sys->sleep(1500);
		wheel = wheel % 66 + 6;
		screen.draw(screen.r, disp.black, nil, (0, 0));
	}
}

# Where the pen is at time t.
point(c: Point, size: real, t: real): Point
{
	R := 1.0;
	r := real wheel / real ring;
	x := (R - r) * math->cos(t) + pen * r * math->cos((R - r) / r * t);
	y := (R - r) * math->sin(t) - pen * r * math->sin((R - r) / r * t);
	return c.add((int (x * size), int (y * size)));
}

# A colour round the wheel of hues.
hue(disp: ref Display, h: int): ref Image
{
	f := h % 60 * 255 / 60;
	r, g, b: int;
	case h / 60 {
	0 =>	(r, g, b) = (255, f, 0);
	1 =>	(r, g, b) = (255 - f, 255, 0);
	2 =>	(r, g, b) = (0, 255, f);
	3 =>	(r, g, b) = (0, 255 - f, 255);
	4 =>	(r, g, b) = (f, 0, 255);
	* =>	(r, g, b) = (255, 0, 255 - f);
	}
	return disp.rgb(r, g, b);
}

gcd(a, b: int): int
{
	while(b != 0)
		(a, b) = (b, a % b);
	return a;
}
