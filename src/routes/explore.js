import { Router } from "express";
import { isHttpUrl } from "../validation.js";

function publicProject(project, submission) {
  const source = submission?.projectSnapshot || project;
  const safeUrl = (value) => isHttpUrl(value) ? value : "";
  return {
    id: project.id,
    title: source.title || project.title,
    description: source.description || "",
    track: source.track === "hardware" ? "hardware" : "software",
    projectType: source.projectType || "",
    radioRelevance: source.radioRelevance || "",
    tags: Array.isArray(source.tags) ? source.tags : [],
    thumbnailUrl: safeUrl(source.thumbnailUrl),
    repoUrl: safeUrl(source.repoUrl),
    demoUrl: safeUrl(source.demoUrl),
    approvedAt: submission?.updatedAt || project.updatedAt,
  };
}

function approvedSubmission(submissions, projectId) {
  return submissions
    .filter((item) => item.projectId === projectId && item.decision === "approved")
    .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))[0];
}

export function exploreRoutes({ store }) {
  const router = Router();

  router.get("/explore", async (req, res) => {
    const [projects, submissions] = await Promise.all([store.list("project"), store.list("submission")]);
    const query = String(req.query.q || "").trim().slice(0, 100);
    const track = ["hardware", "software"].includes(req.query.track) ? req.query.track : "all";
    const search = query.toLocaleLowerCase();
    const results = projects
      .filter((project) => project.status === "approved")
      .map((project) => publicProject(project, approvedSubmission(submissions, project.id)))
      .filter((project) => (track === "all" || project.track === track)
        && (!search || [project.title, project.description, project.projectType, ...project.tags].join(" ").toLocaleLowerCase().includes(search)))
      .sort((a, b) => String(b.approvedAt || "").localeCompare(String(a.approvedAt || "")));
    res.render("explore/index", { title: "Explore projects", projects: results, query, track });
  });

  router.get("/app/projects/:id", async (req, res, next) => {
    if (req.params.id === "new") return next();
    const project = await store.get("project", req.params.id);
    if (project?.userId === req.user?.id) return next();
    if (!project || project.status !== "approved") {
      return res.status(404).render("error", { title: "Signal lost", message: "That project is not available." });
    }
    const submissions = await store.list("submission");
    const publicView = publicProject(project, approvedSubmission(submissions, project.id));
    return res.render("explore/project", {
      title: publicView.title,
      project: publicView,
      social: { title: `${publicView.title} · CQ`, description: publicView.description, image: publicView.thumbnailUrl },
    });
  });

  return router;
}
