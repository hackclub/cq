import { Router } from "express";
import { requireAuth } from "../auth.js";
import { isHttpUrl } from "../validation.js";

function publicProject(project) {
  const safeUrl = (value) => isHttpUrl(value) ? value : "";
  return {
    id: project.id,
    status: project.status || "building",
    title: project.title || "Untitled project",
    description: project.description || "",
    track: project.track === "hardware" ? "hardware" : "software",
    projectType: project.projectType || "",
    radioRelevance: project.radioRelevance || "",
    countryCode: project.countryCode || "",
    licenseGoal: project.licenseGoal || "",
    callsign: project.callsign || "",
    hackatimeProjects: Array.isArray(project.hackatimeProjects) ? project.hackatimeProjects : [],
    tags: Array.isArray(project.tags) ? project.tags : [],
    thumbnailUrl: safeUrl(project.thumbnailUrl),
    repoUrl: safeUrl(project.repoUrl),
    demoUrl: safeUrl(project.demoUrl),
    updatedAt: project.updatedAt || project.createdAt || "",
  };
}

function publicJournal(journal) {
  const imageUrls = Array.isArray(journal.imageUrls) && journal.imageUrls.length ? journal.imageUrls : [journal.imageUrl];
  return {
    id: journal.id,
    title: journal.title || "Project update",
    text: journal.text || "",
    entryDate: journal.entryDate || journal.createdAt,
    minutes: Math.max(0, Number(journal.minutes) || 0),
    imageUrls: [...new Set(imageUrls.filter(isHttpUrl))],
  };
}

export function exploreRoutes({ store }) {
  const router = Router();

  router.get("/explore", requireAuth, async (req, res) => {
    const projects = await store.list("project");
    const query = String(req.query.q || "").trim().slice(0, 100);
    const track = ["hardware", "software"].includes(req.query.track) ? req.query.track : "all";
    const search = query.toLocaleLowerCase();
    const results = projects
      .map(publicProject)
      .filter((project) => (track === "all" || project.track === track)
        && (!search || [project.title, project.description, project.projectType, ...project.tags].join(" ").toLocaleLowerCase().includes(search)))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    res.render("explore/index", { title: "Explore projects", projects: results, query, track });
  });

  router.get("/app/projects/:id", async (req, res, next) => {
    if (req.params.id === "new") return next();
    const project = await store.get("project", req.params.id);
    if (project && req.user && project.userId === req.user.id) return next();
    if (!project) {
      return res.status(404).render("error", { title: "Signal lost", message: "That project is not available." });
    }
    const [allJournals, country, fundingRequests] = await Promise.all([
      store.list("journal"),
      project.countryCode ? store.get("country", project.countryCode) : null,
      project.track === "hardware" ? store.list("funding_request") : [],
    ]);
    const publicView = publicProject(project);
    const journals = allJournals.filter((item) => item.projectId === project.id)
      .sort((a, b) => String(b.entryDate || "").localeCompare(String(a.entryDate || "")) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
      .map(publicJournal);
    const funding = fundingRequests.filter((item) => item.projectId === project.id)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    return res.render("explore/project", {
      title: publicView.title,
      project: publicView,
      journals,
      country: country?.name || "",
      fundingStatus: funding?.status || "",
      social: { title: `${publicView.title} · CQ`, description: publicView.description, image: publicView.thumbnailUrl },
    });
  });

  return router;
}
